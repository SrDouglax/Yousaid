import React, { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { TopicCluster, TopicCut } from '../topic-tree.js';

export interface Point3DData {
  id: string;
  videoId: string;
  videoTitle: string;
  startSeconds: number;
  endSeconds: number;
  text: string;
  x: number;
  y: number;
  z: number;
  /** Só no espaço de vídeos: quantos trechos o vídeo tem */
  chunks?: number;
  /** 0 = vídeo mais antigo do canal, 1 = mais recente */
  recency?: number;
  /** Data relativa da publicação ("2d ago") */
  timeAgo?: string;
}

export interface Match3DData {
  id: string;
  videoId: string;
  videoTitle: string;
  startSeconds: number;
  endSeconds: number;
  url: string;
  score: number;
  x: number;
  y: number;
  z: number;
  distance3D: number;
  text: string;
}

export type ColorMode = 'recent' | 'topic' | 'video' | 'cluster';

interface Rag3DCanvasProps {
  points: Point3DData[];
  query3D: [number, number, number] | null;
  matches: Match3DData[];
  selectedPoint: Point3DData | null;
  autoRotate: boolean;
  colorMode: ColorMode;
  onHoverPoint: (point: Point3DData | null, mousePos: { x: number; y: number } | null) => void;
  onClickPoint: (point: Point3DData) => void;
  /** Chamado quando o navegador não consegue criar o contexto WebGL */
  onWebGLError?: (message: string) => void;
  /** Tamanho dos pontos (fixado na montagem; troque a `key` para mudar) */
  pointSize?: number;
  /** Névoa de temas: cor de cada ponto pelo tema e rótulos no centro de cada um */
  topics?: TopicCut | null;
  fogStyle?: FogStyle;
  /** Tema isolado (índice em topics.clusters): o resto da névoa e dos pontos recua */
  focusTopic?: number | null;
  /** Trechos de um vídeo em ordem de tempo, ligados por uma linha */
  trajectory?: Point3DData[] | null;
  /** Ponto destacado por fora do canvas (hover numa lista) */
  focusPoint?: Point3DData | null;
  /** Pontos acesos por uma descoberta, cada um com a cor do seu grupo; o resto apaga */
  highlight?: Map<string, [number, number, number]> | null;
  /**
   * Player da trajetória: com `active`, a câmera acompanha a curva no trecho atual (atrás e acima dele);
   * com `playing`, avança `stepMs` por trecho. `seek` (nonce muda a cada pedido) pula para um trecho.
   * Avisa cada trecho alcançado, o fim e a interrupção (o usuário mexeu na câmera).
   */
  tour?: {
    active: boolean;
    playing: boolean;
    stepMs: number;
    /** Tempo (ms) de cada trecho até o seguinte, no lugar de `stepMs` (velocidade "real") */
    stepDurations?: number[] | null;
    seek: { index: number; nonce: number };
  };
  onTourStep?: (index: number) => void;
  /** Posição contínua no passeio (3,4 = 40% do caminho entre o trecho 3 e o 4), ~10 vezes por segundo */
  onTourProgress?: (t: number) => void;
  onTourEnd?: () => void;
  onTourInterrupt?: () => void;
  /** Modo seleção: arrastar desenha um retângulo (em vez de girar) e devolve os pontos dentro dele */
  selectMode?: boolean;
  onSelectArea?: (points: Point3DData[]) => void;
  /** A câmera vira para este ponto quando ele muda (passeio por um trajeto) */
  cameraTarget?: Point3DData | null;
  /** Largura (px) coberta por painéis nas laterais: o centro do espaço se desloca para a área livre */
  insets?: { left: number; right: number; top?: number; bottom?: number };
  /** Mostra a névoa (os temas podem estar carregados só para colorir os pontos) */
  showFog?: boolean;
  /** Trechos de vídeos mais antigos que isso (recência 0–1) ficam apagados */
  minRecency?: number;
  /** Multiplicador do tamanho dos pontos */
  pointScale?: number;
  showGrid?: boolean;
  rotateSpeed?: number;
  /** Seta do tempo (layout linha do tempo): antigos à esquerda → recentes à direita */
  timeAxis?: boolean;
  /** Nuvem da busca: relevância de cada ponto para a pergunta, desenhada como um brilho na cor de destaque */
  searchCloud?: { query: string; weights: Map<string, number> } | null;
}

/**
 * Temas que ganham rótulo: os maiores e, junto, os que ficam nas pontas e ilhas do mapa
 * (pequenos, mas são justamente os mais distintos; sem isso as pontas ficavam sem nome)
 */
function withEdgeClusters(clusters: TopicCluster[], limit: number): TopicCluster[] {
  const biggest = [...clusters].sort((a, b) => b.count - a.count).slice(0, limit);
  if (clusters.length <= limit) return biggest;
  const total = clusters.reduce((s, c) => s + c.count, 0) || 1;
  const center = [0, 1, 2].map((k) => clusters.reduce((s, c) => s + c.center[k] * c.count, 0) / total);
  const distance = (c: TopicCluster) => Math.hypot(...c.center.map((v, k) => v - center[k]));
  const edge = clusters
    .filter((c) => !biggest.includes(c))
    .sort((a, b) => distance(b) - distance(a))
    .slice(0, Math.max(2, Math.round(limit / 2)));
  return [...biggest, ...edge];
}

const SEARCH_CLOUD_COLOR: [number, number, number] = [1.0, 0.3, 0.31];
const SEARCH_CLOUD_OPACITY = 0.2;
// Pontos da nuvem: do pouco relevante (cinza quente) ao mais relevante (quase branco rosado)
const SEARCH_POINT_LOW: [number, number, number] = [0.3, 0.1, 0.1];
const SEARCH_POINT_HIGH: [number, number, number] = [1.0, 0.72, 0.72];

export interface FogStyle {
  /** Multiplicador da opacidade base (0–2) */
  intensity: number;
  /** Tamanho de cada mancha, em unidades do espaço */
  spread: number;
  labels: 'none' | 'main' | 'all';
}

export const DEFAULT_FOG_STYLE: FogStyle = { intensity: 1, spread: 18, labels: 'main' };
const LABEL_LIMIT: Record<FogStyle['labels'], number> = { none: 0, main: 12, all: 40 };
// Cores de vértice são lineares e saem convertidas para sRGB: 0.02 aparece como ~15% de brilho
const DIMMED: [number, number, number] = [0.02, 0.02, 0.024];

/**
 * Brilho pela recência: os vídeos mais novos se destacam e o passado vai se apagando.
 * A curva é convexa (poucos pontos no topo) e o resultado volta para o espaço linear das cores de vértice.
 */
function recencyColor(base: [number, number, number], recency: number): [number, number, number] {
  const brightness = 0.1 + 0.9 * Math.pow(recency, 2.2);
  const linear = Math.pow(brightness, 2.2);
  return [base[0] * linear, base[1] * linear, base[2] * linear];
}

// Cores da trajetória: começo neutro → fim no vermelho da marca
const TRAJECTORY_START: [number, number, number] = [0.75, 0.75, 0.8];
const TRAJECTORY_END: [number, number, number] = [1.0, 0.3, 0.31];
const FOG_OPACITY = 0.07;

/** Escala sequencial de altura, perceptível no fundo escuro (estilo viridis) */
const HEIGHT_STOPS: Array<[number, number, number]> = [
  [0.28, 0.1, 0.45],
  [0.13, 0.55, 0.55],
  [0.99, 0.88, 0.2]
];
function heightColor(t: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, t)) * (HEIGHT_STOPS.length - 1);
  const i = Math.min(HEIGHT_STOPS.length - 2, Math.floor(x));
  return lerpColor(HEIGHT_STOPS[i], HEIGHT_STOPS[i + 1], x - i);
}

// Trajetória: pontos da curva entre dois trechos seguidos e quantos trechos antes/depois do foco ficam acesos
const CURVE_SAMPLES = 12;
const FOCUS_RADIUS = 2;
const TRAJECTORY_OPACITY = 0.75;
const TRAJECTORY_DIM_OPACITY = 0.35;
// Campo de visão: abre com a velocidade da câmera (sensação de velocidade) e volta ao normal parada
const BASE_FOV = 55;
// O FOV segue a velocidade da câmera na direção em que ela olha: indo para a frente abre (sensação de
// avançar), indo para trás fecha. Satura suave (tanh) nos dois sentidos, sem teto duro.
const MAX_EXTRA_FOV = 50;
const MAX_NARROW_FOV = 25;
// Velocidade (unidades/segundo) em que o FOV já percorreu ~76% da faixa
const FOV_SPEED_SCALE = 18;
// No passeio os pontos do mapa viram "fantasmas" (aditivos, sem esconder uns aos outros) e só os da trajetória
// ficam sólidos. A mistura aditiva dispensa ordenar por profundidade.
const GHOST_OPACITY = 0.07;
const GHOST_SIZE = 0.4; // fração do tamanho normal
// Cor do resto do mapa no passeio (no lugar do quase preto): com a mistura aditiva vira uma névoa de pontos
const GHOST_COLOR: [number, number, number] = [0.45, 0.5, 0.65];
// Rotação da câmera em volta do ponto durante o passeio (rad/s)
const TOUR_ORBIT_SPEED = 0.05;

// O three.js dá aos pontos um tamanho em pixels que só depende da distância, não do FOV: com o FOV aberto o
// mapa encolhe na tela e os pontos (e a névoa, que soma cor) ficariam relativamente maiores e mais densos.
// Este fator, tan(FOV base / 2) / tan(FOV / 2), acompanha o FOV em todos os materiais de pontos.
const fovPointScale = { value: 1 };
function fovAware(material: THREE.PointsMaterial): THREE.PointsMaterial {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.fovScale = fovPointScale;
    shader.vertexShader = `uniform float fovScale;\n${shader.vertexShader.replace('gl_PointSize = size;', 'gl_PointSize = size * fovScale;')}`;
  };
  return material;
}

/** Comprimento da curva até o ponto (fracionário) `u` */
function arcAtSample(lengths: Float32Array, u: number): number {
  const i = Math.max(0, Math.min(lengths.length - 1, u));
  const i0 = Math.floor(i);
  const i1 = Math.min(lengths.length - 1, i0 + 1);
  return lengths[i0] + (lengths[i1] - lengths[i0]) * (i - i0);
}

/** Ponto da curva a uma distância `s` do início (busca binária no comprimento acumulado) */
function pointAtArc(curve: { positions: number[]; lengths: Float32Array }, s: number): THREE.Vector3 {
  const { positions: p, lengths } = curve;
  const total = lengths[lengths.length - 1];
  const target = Math.max(0, Math.min(total, s));
  let lo = 0;
  let hi = lengths.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (lengths[mid] < target) lo = mid;
    else hi = mid;
  }
  const span = lengths[hi] - lengths[lo];
  const f = span > 1e-9 ? (target - lengths[lo]) / span : 0;
  return new THREE.Vector3(
    p[lo * 3] + (p[hi * 3] - p[lo * 3]) * f,
    p[lo * 3 + 1] + (p[hi * 3 + 1] - p[lo * 3 + 1]) * f,
    p[lo * 3 + 2] + (p[hi * 3 + 2] - p[lo * 3 + 2]) * f
  );
}

function lerpColor(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Mancha gaussiana: bordas somem suavemente, então muitas sobrepostas viram névoa */
function createFogTexture(): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
  grad.addColorStop(0.35, 'rgba(255, 255, 255, 0.55)');
  grad.addColorStop(0.7, 'rgba(255, 255, 255, 0.12)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

function createCircleTexture(): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, 64, 64);
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 30);
  grad.addColorStop(0, 'rgba(255, 255, 255, 1.0)');
  grad.addColorStop(0.75, 'rgba(255, 255, 255, 0.95)');
  grad.addColorStop(0.9, 'rgba(255, 255, 255, 0.5)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');

  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(32, 32, 30, 0, Math.PI * 2);
  ctx.fill();

  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

function getVideoColor(videoId: string): [number, number, number] {
  let hash = 0;
  for (let i = 0; i < videoId.length; i++) {
    hash = (hash << 5) - hash + videoId.charCodeAt(i);
    hash |= 0;
  }
  const hue = Math.abs(hash % 360) / 360;
  const color = new THREE.Color().setHSL(hue, 0.85, 0.58);
  return [color.r, color.g, color.b];
}

// Paradas da escala viridis (perto → longe): sem vermelho, que fica reservado aos resultados
const DISTANCE_STOPS: Array<[number, number, number]> = [
  [0.99, 0.91, 0.15], // amarelo
  [0.37, 0.79, 0.38], // verde
  [0.13, 0.57, 0.55], // verde-água
  [0.23, 0.32, 0.55], // azul
  [0.36, 0.2, 0.5] // roxo (claro o bastante para não sumir no fundo)
];

export const Rag3DCanvas: React.FC<Rag3DCanvasProps> = ({
  points,
  query3D,
  matches,
  selectedPoint,
  autoRotate,
  colorMode,
  onHoverPoint,
  onClickPoint,
  onWebGLError,
  pointSize = 2.4,
  topics = null,
  fogStyle = DEFAULT_FOG_STYLE,
  focusTopic = null,
  trajectory = null,
  focusPoint = null,
  cameraTarget = null,
  highlight = null,
  selectMode = false,
  onSelectArea,
  tour,
  onTourStep,
  onTourProgress,
  onTourEnd,
  onTourInterrupt,
  insets,
  showFog = true,
  minRecency = 0,
  pointScale = 1,
  showGrid = true,
  rotateSpeed = 0.9,
  timeAxis = false,
  searchCloud = null
}) => {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const pointsMeshRef = useRef<THREE.Points | null>(null);
  const selectionGroupRef = useRef<THREE.Group | null>(null);
  const hoverGroupRef = useRef<THREE.Group | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const timeAxisGroupRef = useRef<THREE.Group | null>(null);

  const tourRef = useRef<{
    t: number;
    step: number;
    dir: THREE.Vector3 | null;
    dist: number;
    last: number;
    playing: boolean;
    /** Posição da câmera ao longo da curva (comprimento) e sua velocidade */
    s: number;
    v: number;
    orbit: number;
    /** Velocidade da câmera na direção em que olha (negativa: recuando) */
    speed: number;
    prev: THREE.Vector3;
  } | null>(null);
  const tourStepMsRef = useRef(tour?.stepMs ?? 3500);
  tourStepMsRef.current = tour?.stepMs ?? 3500;
  const onTourStepRef = useRef(onTourStep);
  onTourStepRef.current = onTourStep;
  const onTourProgressRef = useRef(onTourProgress);
  onTourProgressRef.current = onTourProgress;
  const stepDurationsRef = useRef(tour?.stepDurations ?? null);
  stepDurationsRef.current = tour?.stepDurations ?? null;
  const lastProgressAtRef = useRef(0);
  const onTourEndRef = useRef(onTourEnd);
  onTourEndRef.current = onTourEnd;
  const onTourInterruptRef = useRef(onTourInterrupt);
  onTourInterruptRef.current = onTourInterrupt;
  const selectModeRef = useRef(selectMode);
  selectModeRef.current = selectMode;
  const onSelectAreaRef = useRef(onSelectArea);
  onSelectAreaRef.current = onSelectArea;
  const minRecencyRef = useRef(minRecency);
  minRecencyRef.current = minRecency;
  // Retângulo da seleção sendo desenhado (px, relativo ao canvas)
  const [selectBox, setSelectBox] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  const pointScaleRef = useRef(pointScale);
  pointScaleRef.current = pointScale;
  // Deslocamento horizontal da vista (px): anima até o alvo quando um painel abre ou fecha
  const viewShiftRef = useRef(0);
  const viewShiftTargetRef = useRef(0);
  const viewShiftYRef = useRef(0);
  const viewShiftYTargetRef = useRef(0);
  const labelRendererRef = useRef<CSS2DRenderer | null>(null);

  const fogMeshRef = useRef<THREE.Points | null>(null);
  const cloudMeshRef = useRef<THREE.Points | null>(null);
  const cloudLabelRef = useRef<CSS2DObject | null>(null);
  const cloudCurrentRef = useRef<Float32Array | null>(null);
  const cloudTargetRef = useRef<Float32Array | null>(null);
  const cloudTransitioningRef = useRef(false);
  const fogLabelsGroupRef = useRef<THREE.Group | null>(null);
  const fogCurrentColorsRef = useRef<Float32Array | null>(null);
  const fogTargetColorsRef = useRef<Float32Array | null>(null);
  const fogTransitioningRef = useRef(false);

  const trajectoryGroupRef = useRef<THREE.Group | null>(null);
  const highlightGroupRef = useRef<THREE.Group | null>(null);
  const trajectoryLineRef = useRef<Line2 | null>(null);
  const trajectoryProgressRef = useRef(1);
  // Pontos da curva (xyz, cor), para acender o pedaço em foco e mover o brilho sem recalcular
  const trajectoryCurveRef = useRef<{ positions: number[]; colors: number[]; lengths: Float32Array } | null>(null);
  const trajectoryFocusRef = useRef<Line2 | null>(null);
  const cometRef = useRef<THREE.Points | null>(null);

  const currentPositionsRef = useRef<Float32Array | null>(null);
  const targetPositionsRef = useRef<Float32Array | null>(null);
  const pointSetKeyRef = useRef('');
  const currentColorsRef = useRef<Float32Array | null>(null);
  const targetColorsRef = useRef<Float32Array | null>(null);
  const isTransitioningRef = useRef(false);

  const targetCameraTargetRef = useRef<THREE.Vector3 | null>(null);
  // Último alvo de foco automático (tema isolado ou trajetória): a câmera só se move quando ele muda
  const lastAutoFocusRef = useRef<string | null>(null);

  const pointsDataRef = useRef<Point3DData[]>(points);
  pointsDataRef.current = points;

  const onHoverPointRef = useRef(onHoverPoint);
  onHoverPointRef.current = onHoverPoint;

  const onClickPointRef = useRef(onClickPoint);
  onClickPointRef.current = onClickPoint;

  const onWebGLErrorRef = useRef(onWebGLError);
  onWebGLErrorRef.current = onWebGLError;

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const width = container.clientWidth;
    const height = container.clientHeight;

    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x09090b, 0.0035);
    sceneRef.current = scene;

    const camera = new THREE.PerspectiveCamera(BASE_FOV, width / height, 0.5, 2000);
    camera.position.set(0, 35, 175);
    cameraRef.current = camera;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch (err) {
      // Sem WebGL (limite de contextos, GPU bloqueada pelo navegador…): avisa em vez de derrubar a página
      onWebGLErrorRef.current?.((err as Error).message);
      return;
    }
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, window.matchMedia('(pointer: coarse)').matches ? 1.5 : 2));
    renderer.setClearColor(0x000000, 0);
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const labelRenderer = new CSS2DRenderer();
    labelRenderer.setSize(width, height);
    labelRenderer.domElement.style.position = 'absolute';
    labelRenderer.domElement.style.inset = '0';
    labelRenderer.domElement.style.pointerEvents = 'none';
    // O CSS2DRenderer dá z-index aos rótulos; isolados, eles não passam por cima dos painéis
    labelRenderer.domElement.style.isolation = 'isolate';
    container.appendChild(labelRenderer.domElement);
    labelRendererRef.current = labelRenderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.rotateSpeed = 0.8;
    controls.zoomSpeed = 1.1;
    controls.maxDistance = 500;
    controls.minDistance = 15;
    controlsRef.current = controls;
    // Qualquer gesto do usuário (girar, arrastar, zoom) cancela um movimento automático da câmera em curso
    controls.addEventListener('start', () => {
      targetCameraTargetRef.current = null;
      // Mexer na câmera durante o passeio devolve o controle ao usuário
      if (tourRef.current) {
        tourRef.current = null;
        onTourInterruptRef.current?.();
      }
    });

    const ambientLight = new THREE.AmbientLight(0xffffff, 0.8);
    scene.add(ambientLight);

    const dirLight = new THREE.DirectionalLight(0xffffff, 1.2);
    dirLight.position.set(100, 100, 100);
    scene.add(dirLight);

    const gridHelper = new THREE.GridHelper(260, 26, 0x27272a, 0x18181b);
    gridHelper.position.y = -85;
    scene.add(gridHelper);
    gridRef.current = gridHelper;

    const selectionGroup = new THREE.Group();
    scene.add(selectionGroup);
    selectionGroupRef.current = selectionGroup;

    const hoverGroup = new THREE.Group();
    scene.add(hoverGroup);
    hoverGroupRef.current = hoverGroup;

    const fogLabelsGroup = new THREE.Group();
    scene.add(fogLabelsGroup);
    fogLabelsGroupRef.current = fogLabelsGroup;

    const timeAxisGroup = new THREE.Group();
    timeAxisGroup.visible = false;
    scene.add(timeAxisGroup);
    timeAxisGroupRef.current = timeAxisGroup;

    const highlightGroup = new THREE.Group();
    scene.add(highlightGroup);
    highlightGroupRef.current = highlightGroup;

    const trajectoryGroup = new THREE.Group();
    scene.add(trajectoryGroup);
    trajectoryGroupRef.current = trajectoryGroup;

    const hoverDotGeom = new THREE.CircleGeometry(1.6, 24);
    const hoverDotMat = new THREE.MeshBasicMaterial({
      color: 0xfafafa,
      side: THREE.DoubleSide,
      depthTest: false
    });
    const hoverDot = new THREE.Mesh(hoverDotGeom, hoverDotMat);
    hoverDot.renderOrder = 999;
    hoverGroup.add(hoverDot);
    hoverGroup.visible = false;

    let activeHoverIdx: number | null = null;

    const restoreHoverColor = () => {
      if (activeHoverIdx !== null && currentColorsRef.current && targetColorsRef.current) {
        currentColorsRef.current[activeHoverIdx * 3] = targetColorsRef.current[activeHoverIdx * 3];
        currentColorsRef.current[activeHoverIdx * 3 + 1] = targetColorsRef.current[activeHoverIdx * 3 + 1];
        currentColorsRef.current[activeHoverIdx * 3 + 2] = targetColorsRef.current[activeHoverIdx * 3 + 2];
        if (pointsMeshRef.current) {
          pointsMeshRef.current.geometry.attributes.color.needsUpdate = true;
        }
      }
      activeHoverIdx = null;
    };

    const raycaster = new THREE.Raycaster();
    raycaster.params.Points = { threshold: pointSize * 0.75 };
    const mouse = new THREE.Vector2();

    const handleMouseMove = (e: MouseEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      if (!pointsMeshRef.current || !cameraRef.current) return;
      raycaster.params.Points = { threshold: pointSize * pointScaleRef.current * 0.75 };
      raycaster.setFromCamera(mouse, cameraRef.current);
      const intersects = raycaster.intersectObject(pointsMeshRef.current);

      if (intersects.length > 0) {
        intersects.sort((a, b) => (a.distanceToRay ?? 0) - (b.distanceToRay ?? 0));
        const idx = intersects[0].index;
        if (idx !== undefined) {
          const p = pointsDataRef.current[idx];
          if (p) {
            if (activeHoverIdx !== idx) {
              restoreHoverColor();
              activeHoverIdx = idx;
              if (currentColorsRef.current) {
                currentColorsRef.current[idx * 3] = 1.0;
                currentColorsRef.current[idx * 3 + 1] = 1.0;
                currentColorsRef.current[idx * 3 + 2] = 1.0;
                if (pointsMeshRef.current) {
                  pointsMeshRef.current.geometry.attributes.color.needsUpdate = true;
                }
              }
            }

            if (hoverGroupRef.current) {
              hoverGroupRef.current.position.set(p.x, p.y, p.z);
              hoverGroupRef.current.visible = true;
            }
            onHoverPointRef.current(p, { x: e.clientX, y: e.clientY });
            document.body.style.cursor = 'pointer';
            return;
          }
        }
      }

      restoreHoverColor();
      if (hoverGroupRef.current) {
        hoverGroupRef.current.visible = false;
      }
      onHoverPointRef.current(null, null);
      document.body.style.cursor = 'default';
    };

    // Arrastar para girar termina num "click": só conta como clique se o mouse quase não se mexeu
    let pointerDownAt: { x: number; y: number; touch: boolean } | null = null;
    // Modo seleção: canto inicial do retângulo (px no canvas)
    let boxStart: { x: number; y: number } | null = null;
    const local = (e: PointerEvent) => {
      const rect = renderer.domElement.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    };
    const handlePointerDown = (e: PointerEvent) => {
      pointerDownAt = { x: e.clientX, y: e.clientY, touch: e.pointerType === 'touch' };
      if (!selectModeRef.current || e.button !== 0) return;
      boxStart = local(e);
      renderer.domElement.setPointerCapture(e.pointerId);
    };
    const handlePointerMove = (e: PointerEvent) => {
      if (!boxStart) return;
      const at = local(e);
      setSelectBox({ x0: boxStart.x, y0: boxStart.y, x1: at.x, y1: at.y });
    };
    const handlePointerUp = (e: PointerEvent) => {
      if (!boxStart) return;
      const at = local(e);
      const [left, right] = [Math.min(boxStart.x, at.x), Math.max(boxStart.x, at.x)];
      const [top, bottom] = [Math.min(boxStart.y, at.y), Math.max(boxStart.y, at.y)];
      boxStart = null;
      setSelectBox(null);
      if (right - left < 6 || bottom - top < 6) return; // só um clique
      // Projeta cada ponto (na posição em que está desenhado agora) e fica com os que caem no retângulo
      const cam = cameraRef.current;
      const positions = currentPositionsRef.current;
      if (!cam || !positions) return;
      const { width, height } = renderer.domElement.getBoundingClientRect();
      const v = new THREE.Vector3();
      const inside: Point3DData[] = [];
      pointsDataRef.current.forEach((p, i) => {
        if (minRecencyRef.current > 0 && (p.recency ?? 1) < minRecencyRef.current) return; // apagado pelo período
        v.set(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]).project(cam);
        if (v.z < -1 || v.z > 1) return; // atrás da câmera
        const x = ((v.x + 1) / 2) * width;
        const y = ((1 - v.y) / 2) * height;
        if (x >= left && x <= right && y >= top && y <= bottom) inside.push(p);
      });
      onSelectAreaRef.current?.(inside);
    };

    const handleClick = (e: MouseEvent) => {
      if (selectModeRef.current) return;
      // O dedo é menos preciso que o mouse: aceita mais tremida e acerta pontos mais longe
      const touch = pointerDownAt?.touch ?? false;
      if (pointerDownAt && Math.hypot(e.clientX - pointerDownAt.x, e.clientY - pointerDownAt.y) > (touch ? 10 : 5)) return;
      const rect = renderer.domElement.getBoundingClientRect();
      mouse.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      mouse.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;

      if (!pointsMeshRef.current || !cameraRef.current) return;
      raycaster.params.Points = { threshold: pointSize * pointScaleRef.current * (touch ? 2.5 : 0.75) };
      raycaster.setFromCamera(mouse, cameraRef.current);
      const intersects = raycaster.intersectObject(pointsMeshRef.current);

      if (intersects.length > 0) {
        intersects.sort((a, b) => (a.distanceToRay ?? 0) - (b.distanceToRay ?? 0));
        const idx = intersects[0].index;
        if (idx !== undefined) {
          const p = pointsDataRef.current[idx];
          if (p) onClickPointRef.current(p);
        }
      }
    };

    const handleMouseLeave = () => {
      restoreHoverColor();
      if (hoverGroupRef.current) {
        hoverGroupRef.current.visible = false;
      }
      onHoverPointRef.current(null, null);
      document.body.style.cursor = 'default';
    };

    renderer.domElement.addEventListener('mousemove', handleMouseMove);
    renderer.domElement.addEventListener('pointerdown', handlePointerDown);
    renderer.domElement.addEventListener('pointermove', handlePointerMove);
    renderer.domElement.addEventListener('pointerup', handlePointerUp);
    renderer.domElement.addEventListener('click', handleClick);
    renderer.domElement.addEventListener('mouseleave', handleMouseLeave);

    const handleResize = () => {
      if (!container || !camera || !renderer) return;
      const w = container.clientWidth;
      const h = container.clientHeight;
      camera.aspect = w / h;
      camera.setViewOffset(w, h, -viewShiftRef.current, -viewShiftYRef.current, w, h);
      renderer.setSize(w, h);
      labelRenderer.setSize(w, h);
      trajectoryLineRef.current?.material.resolution.set(w, h);
      trajectoryFocusRef.current?.material.resolution.set(w, h);
    };

    window.addEventListener('resize', handleResize);

    // Rótulos que se sobrepõem na tela: o tema maior fica, o menor some até haver espaço
    const projected = new THREE.Vector3();
    const declutterLabels = () => {
      const labels = fogLabelsGroupRef.current?.children as CSS2DObject[] | undefined;
      if (!labels?.length) return;
      const w = renderer.domElement.clientWidth;
      const h = renderer.domElement.clientHeight;
      const placed: Array<[number, number, number, number]> = [];
      for (const label of labels) {
        projected.copy(label.position).project(camera);
        const x = (projected.x * 0.5 + 0.5) * w;
        const y = (-projected.y * 0.5 + 0.5) * h;
        const halfW = label.element.offsetWidth / 2 + 4;
        const halfH = label.element.offsetHeight / 2 + 2;
        const box: [number, number, number, number] = [x - halfW, y - halfH, x + halfW, y + halfH];
        const inView = projected.z < 1;
        const free = placed.every(([l, t, r, b]) => box[2] < l || box[0] > r || box[3] < t || box[1] > b);
        const visible = inView && free;
        label.element.style.opacity = visible ? '1' : '0';
        if (visible) placed.push(box);
      }
    };

    let animationFrameId: number;
    let frame = 0;
    let lastFrameAt = performance.now();
    let ghostSize = 1;

    const animate = () => {
      animationFrameId = requestAnimationFrame(animate);

      controls.update();

      {
        const now = performance.now();
        const dt = Math.min(0.1, Math.max(0.001, (now - lastFrameAt) / 1000));
        lastFrameAt = now;
        // Só no passeio, pela velocidade ao longo da curva (suavizada): girar e dar zoom à mão não mexem nele
        const forward = tourRef.current?.speed ?? 0;
        const wanted = BASE_FOV + (forward >= 0 ? MAX_EXTRA_FOV : MAX_NARROW_FOV) * Math.tanh(forward / FOV_SPEED_SCALE);
        if (Math.abs(camera.fov - wanted) > 0.02) {
          camera.fov += (wanted - camera.fov) * (1 - Math.exp(-dt * 3));
          camera.updateProjectionMatrix();
          fovPointScale.value = Math.tan((BASE_FOV * Math.PI) / 360) / Math.tan((camera.fov * Math.PI) / 360);
        }

        const pointsMaterial = pointsMeshRef.current?.material as THREE.PointsMaterial | undefined;
        if (pointsMaterial) {
          const ghost = tourRef.current !== null;
          ghostSize += ((ghost ? GHOST_SIZE : 1) - ghostSize) * (1 - Math.exp(-dt * 3));
          pointsMaterial.size = (pointsMaterial.userData.baseSize ?? pointsMaterial.size) * ghostSize;
          if (ghost && !pointsMaterial.transparent) {
            // Entra já a meio caminho: aditivo com opacidade 1 daria um clarão
            Object.assign(pointsMaterial, { transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, alphaTest: 0.01, opacity: 0.6 });
            pointsMaterial.needsUpdate = true;
          }
          if (pointsMaterial.transparent) {
            const goal = ghost ? GHOST_OPACITY : 0.6;
            pointsMaterial.opacity += (goal - pointsMaterial.opacity) * (1 - Math.exp(-dt * 3));
            if (!ghost && pointsMaterial.opacity > 0.55) {
              Object.assign(pointsMaterial, { transparent: false, blending: THREE.NormalBlending, depthWrite: true, alphaTest: 0.5, opacity: 1 });
              pointsMaterial.needsUpdate = true;
            }
          }
        }
      }

      if (isTransitioningRef.current && pointsMeshRef.current) {
        const curPos = currentPositionsRef.current;
        const tgtPos = targetPositionsRef.current;
        const curCol = currentColorsRef.current;
        const tgtCol = targetColorsRef.current;

        if (curPos && tgtPos && curCol && tgtCol) {
          let maxPosDiff = 0;
          let maxColDiff = 0;
          const len = curPos.length;
          for (let i = 0; i < len; i++) {
            const diffP = tgtPos[i] - curPos[i];
            curPos[i] += diffP * 0.12;
            const diffC = tgtCol[i] - curCol[i];
            curCol[i] += diffC * 0.14;
            const absP = Math.abs(diffP);
            const absC = Math.abs(diffC);
            if (absP > maxPosDiff) maxPosDiff = absP;
            if (absC > maxColDiff) maxColDiff = absC;
          }

          pointsMeshRef.current.geometry.attributes.position.needsUpdate = true;
          pointsMeshRef.current.geometry.attributes.color.needsUpdate = true;

          if (maxPosDiff < 0.02 && maxColDiff < 0.005) {
            curPos.set(tgtPos);
            curCol.set(tgtCol);
            pointsMeshRef.current.geometry.attributes.position.needsUpdate = true;
            pointsMeshRef.current.geometry.attributes.color.needsUpdate = true;
            isTransitioningRef.current = false;
          }
        }
      }

      if (fogTransitioningRef.current && fogMeshRef.current) {
        const cur = fogCurrentColorsRef.current;
        const tgt = fogTargetColorsRef.current;
        if (cur && tgt) {
          let maxDiff = 0;
          for (let i = 0; i < cur.length; i++) {
            const diff = tgt[i] - cur[i];
            cur[i] += diff * 0.1;
            if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
          }
          if (maxDiff < 0.004) {
            cur.set(tgt);
            fogTransitioningRef.current = false;
          }
          fogMeshRef.current.geometry.attributes.color.needsUpdate = true;
        }
      }

      // A nuvem da busca acende e apaga suavemente
      if (cloudTransitioningRef.current && cloudMeshRef.current) {
        const cur = cloudCurrentRef.current;
        const tgt = cloudTargetRef.current;
        if (cur && tgt) {
          let maxDiff = 0;
          for (let i = 0; i < cur.length; i++) {
            const diff = tgt[i] - cur[i];
            cur[i] += diff * 0.12;
            if (Math.abs(diff) > maxDiff) maxDiff = Math.abs(diff);
          }
          if (maxDiff < 0.003) {
            cur.set(tgt);
            cloudTransitioningRef.current = false;
          }
          cloudMeshRef.current.geometry.attributes.color.needsUpdate = true;
        }
      }

      // A linha da trajetória se desenha do começo ao fim do vídeo
      if (trajectoryProgressRef.current < 1 && trajectoryLineRef.current) {
        // Desenho com desaceleração no fim; um brilho vai na ponta da linha enquanto ela cresce
        trajectoryProgressRef.current = Math.min(1, trajectoryProgressRef.current + 0.012);
        const eased = 1 - Math.pow(1 - trajectoryProgressRef.current, 2.2);
        const geom = trajectoryLineRef.current.geometry as LineGeometry;
        const segments = (geom.attributes.instanceStart as THREE.InterleavedBufferAttribute).count;
        geom.instanceCount = Math.max(1, Math.ceil(segments * eased));
        const curve = trajectoryCurveRef.current;
        const comet = cometRef.current;
        if (curve && comet) {
          const head = Math.min(curve.positions.length / 3 - 1, Math.round((curve.positions.length / 3 - 1) * eased));
          comet.position.set(curve.positions[head * 3], curve.positions[head * 3 + 1], curve.positions[head * 3 + 2]);
          comet.visible = trajectoryProgressRef.current < 1;
        }
      }

      if (
        Math.abs(viewShiftTargetRef.current - viewShiftRef.current) > 0.5 ||
        Math.abs(viewShiftYTargetRef.current - viewShiftYRef.current) > 0.5
      ) {
        viewShiftRef.current += (viewShiftTargetRef.current - viewShiftRef.current) * 0.15;
        viewShiftYRef.current += (viewShiftYTargetRef.current - viewShiftYRef.current) * 0.15;
        const w = container.clientWidth;
        const h = container.clientHeight;
        camera.setViewOffset(w, h, -viewShiftRef.current, -viewShiftYRef.current, w, h);
      }

      const tour = tourRef.current;
      const tourCurve = trajectoryCurveRef.current;
      if (tour && tourCurve) {
        const now = performance.now();
        const dt = Math.min(0.1, (now - tour.last) / 1000);
        tour.last = now;
        const samples = tourCurve.positions.length / 3;
        const lastStep = (samples - 1) / CURVE_SAMPLES;
        // Relógio lógico do passeio (trecho atual), que dita a legenda e a lista
        if (tour.playing) {
          const durations = stepDurationsRef.current;
          const stepMs = durations?.[Math.floor(tour.t)] ?? tourStepMsRef.current;
          tour.t += (dt * 1000) / Math.max(50, stepMs);
        }
        if (tour.t >= lastStep) {
          tour.t = lastStep;
          if (tour.playing) {
            tour.playing = false;
            onTourEndRef.current?.();
          }
        }
        if (now - lastProgressAtRef.current > 100) {
          lastProgressAtRef.current = now;
          onTourProgressRef.current?.(tour.t);
        }
        const step = Math.floor(tour.t + 0.5);
        if (step !== tour.step) {
          tour.step = step;
          onTourStepRef.current?.(step);
        }

        // A câmera não anda "um trecho por vez" (trechos seguidos ficam a distâncias muito diferentes no mapa):
        // persegue a posição ao longo do COMPRIMENTO da curva com uma mola amortecida, então acelera e
        // desacelera aos poucos. Tudo em função do tempo, não da taxa de quadros.
        const goal = arcAtSample(tourCurve.lengths, tour.t * CURVE_SAMPLES);
        const omega = 2.2;
        tour.v += (omega * omega * (goal - tour.s) - 2 * omega * tour.v) * dt;
        tour.s += tour.v * dt;
        const pos = pointAtArc(tourCurve, tour.s);
        // Acompanha como um drone: mantém o ângulo de onde se olhava, a uma distância fixa, girando devagar em
        // volta. Seguir o rumo da linha fazia a câmera ir de um lado para o outro nos zigue-zagues.
        tour.dir!.applyAxisAngle(new THREE.Vector3(0, 1, 0), dt * TOUR_ORBIT_SPEED);
        camera.position.lerp(pos.clone().addScaledVector(tour.dir!, tour.dist), 1 - Math.exp(-dt * 2.5));
        controls.target.lerp(pos, 1 - Math.exp(-dt * 6));
        // Velocidade da câmera na direção em que olha (positiva para a frente), bem suavizada, para o FOV
        const forward = camera.getWorldDirection(new THREE.Vector3()).dot(camera.position.clone().sub(tour.prev)) / dt;
        tour.prev.copy(camera.position);
        tour.speed += (forward - tour.speed) * (1 - Math.exp(-dt * 1.2));
      } else if (targetCameraTargetRef.current) {
        controls.target.lerp(targetCameraTargetRef.current, 0.04);
        if (controls.target.distanceTo(targetCameraTargetRef.current) < 0.15) {
          targetCameraTargetRef.current = null;
        }
      }

      if (selectionGroup.children.length > 0 && camera) {
        (selectionGroup.children[0] as THREE.Mesh).lookAt(camera.position);
      }

      if (hoverGroup.visible && camera && hoverGroup.children.length > 0) {
        (hoverGroup.children[0] as THREE.Mesh).lookAt(camera.position);
      }

      renderer.render(scene, camera);
      labelRenderer.render(scene, camera);
      if (++frame % 8 === 0) declutterLabels();
    };

    animate();

    return () => {
      cancelAnimationFrame(animationFrameId);
      window.removeEventListener('resize', handleResize);
      renderer.domElement.removeEventListener('mousemove', handleMouseMove);
      renderer.domElement.removeEventListener('pointerdown', handlePointerDown);
      renderer.domElement.removeEventListener('pointermove', handlePointerMove);
      renderer.domElement.removeEventListener('pointerup', handlePointerUp);
      renderer.domElement.removeEventListener('click', handleClick);
      renderer.domElement.removeEventListener('mouseleave', handleMouseLeave);
      controls.dispose();
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose();
        const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
        (Array.isArray(material) ? material : material ? [material] : []).forEach((m) => m.dispose());
      });
      renderer.dispose();
      // dispose() não libera o contexto WebGL; sem isso o navegador esgota o limite (~16) e recusa novos
      renderer.forceContextLoss();
      // A cena é descartada: força os pontos a serem recriados na próxima montagem (ex.: StrictMode)
      pointsMeshRef.current = null;
      fogMeshRef.current = null;
      cloudMeshRef.current = null;
      cloudLabelRef.current = null;
      trajectoryLineRef.current = null;
      if (container.contains(renderer.domElement)) {
        container.removeChild(renderer.domElement);
      }
      if (container.contains(labelRenderer.domElement)) {
        container.removeChild(labelRenderer.domElement);
      }
    };
  }, []);

  useEffect(() => {
    if (controlsRef.current) {
      controlsRef.current.autoRotate = autoRotate;
      controlsRef.current.autoRotateSpeed = rotateSpeed;
    }
  }, [autoRotate, rotateSpeed]);

  useEffect(() => {
    if (gridRef.current) gridRef.current.visible = showGrid;
  }, [showGrid]);

  // Vídeos têm pontos maiores e mais espaçados: a mancha cresce junto
  const cloudSize = fogStyle.spread * (pointSize < 4 ? 1.2 : 1.9) * Math.sqrt(pointScale);

  // Nuvem da busca: uma mancha por ponto relevante, mais forte quanto mais ligado à pergunta
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || points.length === 0) return;
    const count = points.length;

    const target = new Float32Array(count * 3);
    let sx = 0, sy = 0, sz = 0, sw = 0;
    if (searchCloud) {
      points.forEach((p, i) => {
        const w = searchCloud.weights.get(p.id);
        if (!w) return;
        target.set(SEARCH_CLOUD_COLOR.map((c) => c * w), i * 3);
        sx += p.x * w;
        sy += p.y * w;
        sz += p.z * w;
        sw += w;
      });
    }
    cloudTargetRef.current = target;

    let mesh = cloudMeshRef.current;
    if (!mesh || (mesh.geometry.attributes.position as THREE.BufferAttribute).count !== count) {
      if (!searchCloud) return; // nada a mostrar e nada criado ainda
      if (mesh) {
        scene.remove(mesh);
        mesh.geometry.dispose();
      }
      // Compartilha as posições dos pontos: acompanha trocas de layout
      const shared = pointsMeshRef.current?.geometry.attributes.position as THREE.BufferAttribute | undefined;
      const positionAttr =
        shared && shared.count === count
          ? shared
          : new THREE.BufferAttribute(new Float32Array(points.flatMap((p) => [p.x, p.y, p.z])), 3);
      const colors = new Float32Array(count * 3);
      cloudCurrentRef.current = colors;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', positionAttr);
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      mesh = new THREE.Points(
        geometry,
        fovAware(new THREE.PointsMaterial({
          size: cloudSize,
          map: createFogTexture(),
          vertexColors: true,
          transparent: true,
          opacity: SEARCH_CLOUD_OPACITY * fogStyle.intensity,
          blending: THREE.AdditiveBlending,
          depthWrite: false
        }))
      );
      mesh.renderOrder = -1;
      mesh.raycast = () => {};
      scene.add(mesh);
      cloudMeshRef.current = mesh;
    }
    cloudTransitioningRef.current = true;

    // Rótulo com a pergunta no centro de massa da nuvem
    if (cloudLabelRef.current) {
      cloudLabelRef.current.element.remove();
      scene.remove(cloudLabelRef.current);
      cloudLabelRef.current = null;
    }
    if (searchCloud && sw > 0) {
      const el = document.createElement('div');
      el.className = 'search-cloud-label';
      el.textContent = searchCloud.query;
      const label = new CSS2DObject(el);
      label.position.set(sx / sw, sy / sw, sz / sw);
      scene.add(label);
      cloudLabelRef.current = label;
    }
  }, [searchCloud, points, pointSize]);

  // Intensidade/espalhamento (aba Temas) e tamanho dos pontos valem também para o brilho da busca
  useEffect(() => {
    const mesh = cloudMeshRef.current;
    if (!mesh) return;
    const material = mesh.material as THREE.PointsMaterial;
    material.size = cloudSize;
    material.opacity = SEARCH_CLOUD_OPACITY * fogStyle.intensity;
  }, [cloudSize, fogStyle.intensity, searchCloud]);

  // Seta fina sob a nuvem na direção do tempo, com "antigos" e "recentes" nas pontas
  useEffect(() => {
    const group = timeAxisGroupRef.current;
    if (!group) return;
    group.visible = timeAxis;
    if (!timeAxis || group.children.length > 0) return;

    const y = -92;
    const color = 0x71717a;
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-92, y, 0), new THREE.Vector3(90, y, 0)]),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.8 })
    );
    const head = new THREE.Mesh(new THREE.ConeGeometry(1.4, 5, 16), new THREE.MeshBasicMaterial({ color }));
    head.rotation.z = -Math.PI / 2; // o cone nasce apontando para +y; gira para +x
    head.position.set(92, y, 0);
    [line, head].forEach((obj) => {
      obj.raycast = () => {};
      group.add(obj);
    });

    const label = (text: string, x: number) => {
      const el = document.createElement('div');
      el.className = 'time-axis-label';
      el.textContent = text;
      const obj = new CSS2DObject(el);
      obj.position.set(x, y - 6, 0);
      group.add(obj);
    };
    label('antigos', -84);
    label('recentes →', 82);
  }, [timeAxis]);

  useEffect(() => {
    const mesh = pointsMeshRef.current;
    // O tamanho fica em userData: o laço de animação o multiplica (os pontos encolhem no passeio)
    if (mesh) (mesh.material as THREE.PointsMaterial).userData.baseSize = pointSize * pointScale;
  }, [pointScale, pointSize, points]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || points.length === 0) return;

    const count = points.length;
    const tgtPositions = new Float32Array(count * 3);
    const tgtColors = new Float32Array(count * 3);
    const matchIdSet = new Set(matches.map((m) => m.id));
    // Na trajetória, os trechos do vídeo ganham a cor do seu momento e o resto apaga
    const trajectoryIndex = new Map((trajectory ?? []).map((p, i) => [p.id, i]));
    const trajectoryLast = Math.max(1, (trajectory?.length ?? 1) - 1);
    const tourActive = Boolean(tour?.active);

    // Faixa de altura dos pontos (percentis 2–98), para a escala de cor usar o mapa inteiro
    const ys = points.map((p) => p.y).sort((a, b) => a - b);
    const heightLow = ys[Math.floor(ys.length * 0.02)] ?? -80;
    const heightSpan = Math.max(1e-6, (ys[Math.floor(ys.length * 0.98)] ?? 80) - heightLow);

    for (let i = 0; i < count; i++) {
      const p = points[i];
      tgtPositions[i * 3] = p.x;
      tgtPositions[i * 3 + 1] = p.y;
      tgtPositions[i * 3 + 2] = p.z;

      const isMatch = matchIdSet.has(p.id);

      if (selectedPoint && p.id === selectedPoint.id) {
        tgtColors[i * 3] = 1.0;
        tgtColors[i * 3 + 1] = 1.0;
        tgtColors[i * 3 + 2] = 1.0;
      } else if (highlight) {
        const color = highlight.get(p.id);
        tgtColors.set(color ? lerpColor(color, [1, 1, 1], 0.15) : DIMMED, i * 3);
      } else if (trajectory) {
        const step = trajectoryIndex.get(p.id);
        const [r, g, b] =
          step === undefined
            ? tourActive
              ? GHOST_COLOR
              : DIMMED
            : lerpColor(TRAJECTORY_START, TRAJECTORY_END, step / trajectoryLast);
        tgtColors[i * 3] = r;
        tgtColors[i * 3 + 1] = g;
        tgtColors[i * 3 + 2] = b;
      } else if (isMatch) {
        tgtColors[i * 3] = 1.0;
        tgtColors[i * 3 + 1] = 0.3;
        tgtColors[i * 3 + 2] = 0.31;
      } else if (searchCloud) {
        // Busca ativa: só a área da pergunta tem cor; o resto quase some
        const w = searchCloud.weights.get(p.id) ?? 0;
        tgtColors.set(w > 0 ? lerpColor(SEARCH_POINT_LOW, SEARCH_POINT_HIGH, Math.pow(w, 0.45)) : DIMMED, i * 3);
      } else if (minRecency > 0 && (p.recency ?? 1) < minRecency) {
        // Fora do período escolhido
        tgtColors.set(DIMMED, i * 3);
      } else if (colorMode === 'recent' && !(topics && focusTopic !== null && topics.clusterOfPoint[i] !== focusTopic)) {
        // Com a névoa ligada, a cor base é a do tema; sem ela, branco
        const cluster = topics && showFog ? topics.clusterOfPoint[i] : -1;
        const base: [number, number, number] =
          cluster >= 0 ? lerpColor(topics!.clusters[cluster].color, [1, 1, 1], 0.2) : [1, 1, 1];
        const [r, g, b] = recencyColor(base, p.recency ?? 0.5);
        tgtColors[i * 3] = r;
        tgtColors[i * 3 + 1] = g;
        tgtColors[i * 3 + 2] = b;
      } else if (topics && (focusTopic !== null || colorMode === 'topic')) {
        const cluster = topics.clusterOfPoint[i];
        const dimmed = cluster < 0 || (focusTopic !== null && cluster !== focusTopic);
        const [r, g, b] = dimmed ? DIMMED : lerpColor(topics.clusters[cluster].color, [1, 1, 1], 0.25);
        tgtColors[i * 3] = r;
        tgtColors[i * 3 + 1] = g;
        tgtColors[i * 3 + 2] = b;
      } else if (colorMode === 'video') {
        const [r, g, b] = getVideoColor(p.videoId);
        tgtColors[i * 3] = r;
        tgtColors[i * 3 + 1] = g;
        tgtColors[i * 3 + 2] = b;
      } else {
        // Altura: roxo escuro (embaixo) → verde-azulado → amarelo (em cima), na faixa real do mapa atual
        tgtColors.set(heightColor((p.y - heightLow) / heightSpan), i * 3);
      }
    }

    targetPositionsRef.current = tgtPositions;
    targetColorsRef.current = tgtColors;

    // Outro conjunto de pontos (troca de canal): os buffers antigos não correspondem aos novos, então
    // os pontos são recriados no lugar em vez de animados a partir de posições de outro canal
    const pointSetKey = `${count}:${points[0].id}:${points[count - 1].id}`;
    const newSet = pointSetKeyRef.current !== pointSetKey;
    pointSetKeyRef.current = pointSetKey;
    const buildGeometry = () => {
      const geometry = new THREE.BufferGeometry();
      const curPos = new Float32Array(tgtPositions);
      const curCol = new Float32Array(tgtColors);
      currentPositionsRef.current = curPos;
      currentColorsRef.current = curCol;
      geometry.setAttribute('position', new THREE.BufferAttribute(curPos, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(curCol, 3));
      return geometry;
    };

    if (pointsMeshRef.current && newSet) {
      const mesh = pointsMeshRef.current;
      mesh.geometry.dispose();
      mesh.geometry = buildGeometry();
      isTransitioningRef.current = false;
      // A nuvem da busca usava as posições antigas: é recriada na próxima busca
      if (cloudMeshRef.current) {
        scene.remove(cloudMeshRef.current);
        cloudMeshRef.current.geometry.dispose();
        cloudMeshRef.current = null;
      }
    } else if (!pointsMeshRef.current) {
      const geometry = buildGeometry();

      const sprite = createCircleTexture();
      // Opaco com depth write: cada ponto esconde os que estão atrás dele. Transparente e sem
      // depth write, eles saem na ordem do buffer e pontos do fundo aparecem por cima.
      // O alphaTest recorta o círculo do sprite.
      const material = fovAware(new THREE.PointsMaterial({
        size: pointSize * pointScale,
        map: sprite,
        vertexColors: true,
        alphaTest: 0.5,
        depthWrite: true
      }));

      material.userData.baseSize = pointSize * pointScale;
      const mesh = new THREE.Points(geometry, material);
      scene.add(mesh);
      pointsMeshRef.current = mesh;
    } else {
      isTransitioningRef.current = true;
    }
  }, [points, matches, colorMode, query3D, selectedPoint, trajectory, highlight, topics, focusTopic, minRecency, showFog, searchCloud, tour?.active]);

  // Névoa de temas: uma mancha translúcida por trecho, na cor do seu tema, somadas (additive)
  useEffect(() => {
    const scene = sceneRef.current;
    const labelsGroup = fogLabelsGroupRef.current;
    if (!scene || !labelsGroup) return;

    while (labelsGroup.children.length > 0) {
      const label = labelsGroup.children[0] as CSS2DObject;
      label.element.remove();
      labelsGroup.remove(label);
    }

    if (!topics || !showFog || points.length === 0) {
      if (fogMeshRef.current) fogMeshRef.current.visible = false;
      return;
    }

    const count = points.length;
    const target = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const cluster = topics.clusterOfPoint[i];
      if (cluster < 0) continue; // trecho novo, ainda sem tema: fica fora da névoa
      if (minRecency > 0 && (points[i].recency ?? 1) < minRecency) continue; // fora do período
      let fade = focusTopic !== null && cluster !== focusTopic ? 0.03 : 1;
      if (searchCloud) fade *= 0.04 + 0.96 * (searchCloud.weights.get(points[i].id) ?? 0);
      const [r, g, b] = topics.clusters[cluster].color.map((v) => v * fade);
      target[i * 3] = r;
      target[i * 3 + 1] = g;
      target[i * 3 + 2] = b;
    }
    fogTargetColorsRef.current = target;

    const mesh = fogMeshRef.current;
    const samePoints = mesh && (mesh.geometry.attributes.position as THREE.BufferAttribute).count === count;
    if (mesh && samePoints) {
      mesh.visible = true;
      fogTransitioningRef.current = true;
    } else {
      if (mesh) {
        scene.remove(mesh);
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
      }
      // Mesmo buffer de posições dos pontos: numa troca de layout a névoa viaja junto com eles
      const shared = pointsMeshRef.current?.geometry.attributes.position as THREE.BufferAttribute | undefined;
      const positionAttr =
        shared && shared.count === count
          ? shared
          : new THREE.BufferAttribute(new Float32Array(points.flatMap((p) => [p.x, p.y, p.z])), 3);
      const colors = new Float32Array(count * 3); // começa apagada e acende na transição
      fogCurrentColorsRef.current = colors;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', positionAttr);
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      const material = fovAware(new THREE.PointsMaterial({
        size: fogStyle.spread,
        map: createFogTexture(),
        vertexColors: true,
        transparent: true,
        opacity: FOG_OPACITY,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      }));
      const fog = new THREE.Points(geometry, material);
      fog.renderOrder = -1;
      fog.raycast = () => {}; // a névoa não disputa o hover com os pontos
      scene.add(fog);
      fogMeshRef.current = fog;
      fogTransitioningRef.current = true;
    }

    // Rótulos: na trajetória, as áreas por onde o vídeo passa, sobre o trecho da linha dentro de cada uma;
    // fora dela, os maiores temas (ou só o isolado), no centro de cada um
    const minCount = Math.max(12, count * 0.008);
    let labeled: Array<{ cluster: TopicCut['clusters'][number]; position: [number, number, number] }>;
    if (trajectory) {
      const indexOf = new Map(points.map((p, i) => [p.id, i]));
      const visits = new Map<number, number[][]>();
      for (const p of trajectory) {
        const cluster = topics.clusterOfPoint[indexOf.get(p.id) ?? -1] ?? -1;
        if (cluster < 0) continue;
        if (!visits.has(cluster)) visits.set(cluster, []);
        visits.get(cluster)!.push([p.x, p.y, p.z]);
      }
      labeled = [...visits.entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .map(([cluster, coords]) => ({
          cluster: topics.clusters[cluster],
          position: [0, 1, 2].map((k) => coords.reduce((sum, c) => sum + c[k], 0) / coords.length) as [number, number, number]
        }));
    } else {
      labeled = (
        focusTopic !== null
          ? [topics.clusters[focusTopic]].filter(Boolean)
          : withEdgeClusters(
              topics.clusters.filter((c) => c.count >= minCount && c.node.keywords.length > 0),
              LABEL_LIMIT[fogStyle.labels]
            )
      ).map((cluster) => ({ cluster, position: cluster.center }));
    }
    labeled.forEach(({ cluster, position }) => {
        // Externo: posicionado pelo renderer e escondido na sobreposição; interno: animação de entrada
        const el = document.createElement('div');
        el.className = 'topic-label';
        el.style.opacity = '0';
        const text = document.createElement('span');
        const [r, g, b] = cluster.color.map((v) => Math.round(Math.min(1, v * 0.55 + 0.45) * 255));
        text.style.color = `rgb(${r} ${g} ${b})`;
        text.textContent = cluster.node.keywords.slice(0, 3).join(' · ');
        el.appendChild(text);
        const label = new CSS2DObject(el);
        label.position.set(...position);
        labelsGroup.add(label);
      });
  }, [points, topics, focusTopic, fogStyle.labels, trajectory, showFog, minRecency, searchCloud]);

  // Intensidade e espalhamento mudam o material sem recriar a névoa
  useEffect(() => {
    const fog = fogMeshRef.current;
    if (!fog) return;
    const material = fog.material as THREE.PointsMaterial;
    material.opacity = FOG_OPACITY * fogStyle.intensity * (trajectory ? 0.3 : 1);
    material.size = fogStyle.spread;
  }, [fogStyle.intensity, fogStyle.spread, trajectory, topics]);

  // Isolar um tema leva a câmera até ele
  useEffect(() => {
    const cluster = focusTopic === null ? null : topics?.clusters[focusTopic];
    const key = cluster ? `tema:${cluster.node.id}` : null;
    if (!cluster) {
      if (lastAutoFocusRef.current?.startsWith('tema:')) lastAutoFocusRef.current = null; // reabrir o mesmo tema volta a focar
      return;
    }
    if (key === lastAutoFocusRef.current) return;
    lastAutoFocusRef.current = key;
    targetCameraTargetRef.current = new THREE.Vector3(...cluster.center);
  }, [focusTopic, topics]);

  // Descoberta: os pontos acesos são redesenhados maiores e por cima de tudo, para não sumirem no meio da nuvem
  useEffect(() => {
    const group = highlightGroupRef.current;
    if (!group) return;
    while (group.children.length > 0) {
      const child = group.children[0] as THREE.Points;
      child.geometry.dispose();
      (child.material as THREE.Material).dispose();
      group.remove(child);
    }
    if (!highlight || highlight.size === 0) return;
    const lit = points.filter((p) => highlight.has(p.id));
    const positions = new Float32Array(lit.length * 3);
    const colors = new Float32Array(lit.length * 3);
    lit.forEach((p, i) => {
      positions.set([p.x, p.y, p.z], i * 3);
      colors.set(lerpColor(highlight.get(p.id)!, [1, 1, 1], 0.1), i * 3);
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const mesh = new THREE.Points(
      geometry,
      fovAware(new THREE.PointsMaterial({
        // Poucos pontos acesos ficam bem maiores; muitos (um tema inteiro), só um pouco
        size: pointSize * (lit.length <= 60 ? 2.4 : 1.4),
        map: createCircleTexture(),
        vertexColors: true,
        alphaTest: 0.5,
        depthTest: false
      }))
    );
    mesh.renderOrder = 11;
    mesh.raycast = () => {};
    group.add(mesh);
  }, [highlight, points, pointSize]);

  // Trajetória: linha pelos trechos do vídeo em ordem de tempo, com marcas de início e fim
  useEffect(() => {
    const group = trajectoryGroupRef.current;
    const renderer = rendererRef.current;
    if (!group) return;

    while (group.children.length > 0) {
      const child = group.children[0] as THREE.Mesh;
      child.geometry?.dispose();
      (child.material as THREE.Material | undefined)?.dispose();
      group.remove(child);
    }
    trajectoryLineRef.current = null;
    trajectoryFocusRef.current = null;
    trajectoryCurveRef.current = null;
    cometRef.current = null;
    if (!trajectory || trajectory.length === 0) {
      if (lastAutoFocusRef.current?.startsWith('trajetoria:')) lastAutoFocusRef.current = null;
      return;
    }

    if (trajectory.length > 1) {
      // Curva que passa exatamente por cada trecho, suave entre eles (Catmull-Rom centrípeta: não faz laços
      // nem passa do ponto)
      const curve = new THREE.CatmullRomCurve3(
        trajectory.map((p) => new THREE.Vector3(p.x, p.y, p.z)),
        false,
        'centripetal'
      );
      const samples = curve.getPoints((trajectory.length - 1) * CURVE_SAMPLES);
      const positions: number[] = [];
      const colors: number[] = [];
      samples.forEach((v, i) => {
        positions.push(v.x, v.y, v.z);
        colors.push(...lerpColor(TRAJECTORY_START, TRAJECTORY_END, i / (samples.length - 1)));
      });
      // Comprimento acumulado até cada ponto da curva: a câmera anda por ele, em velocidade uniforme
      const lengths = new Float32Array(samples.length);
      for (let i = 1; i < samples.length; i++) lengths[i] = lengths[i - 1] + samples[i].distanceTo(samples[i - 1]);
      trajectoryCurveRef.current = { positions, colors, lengths };
      const geometry = new LineGeometry();
      geometry.setPositions(positions);
      geometry.setColors(colors);
      const size = renderer ? renderer.getSize(new THREE.Vector2()) : new THREE.Vector2(1, 1);
      // Fina e translúcida por cima de tudo (sem depth test); o pedaço em foco é desenhado à parte, aceso
      const material = new LineMaterial({
        linewidth: 1.8,
        vertexColors: true,
        transparent: true,
        opacity: TRAJECTORY_OPACITY,
        depthTest: false,
        depthWrite: false
      });
      material.resolution.set(size.x, size.y);
      const line = new Line2(geometry, material);
      line.renderOrder = 10;
      line.computeLineDistances();
      line.raycast = () => {};
      geometry.instanceCount = 1;
      group.add(line);
      trajectoryLineRef.current = line;
      trajectoryProgressRef.current = 0;

      const comet = new THREE.Points(
        new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3)),
        fovAware(new THREE.PointsMaterial({
          size: pointSize * 4,
          map: createFogTexture(),
          color: 0xffffff,
          transparent: true,
          opacity: 0.9,
          blending: THREE.AdditiveBlending,
          depthTest: false,
          depthWrite: false
        }))
      );
      comet.renderOrder = 13;
      comet.raycast = () => {};
      comet.position.set(positions[0], positions[1], positions[2]);
      group.add(comet);
      cometRef.current = comet;
    }

    // Os trechos do vídeo viram "estações" maiores sobre a linha
    const stationPositions = new Float32Array(trajectory.length * 3);
    const stationColors = new Float32Array(trajectory.length * 3);
    trajectory.forEach((p, i) => {
      stationPositions.set([p.x, p.y, p.z], i * 3);
      stationColors.set(lerpColor(TRAJECTORY_START, TRAJECTORY_END, i / Math.max(1, trajectory.length - 1)), i * 3);
    });
    const stationGeom = new THREE.BufferGeometry();
    stationGeom.setAttribute('position', new THREE.BufferAttribute(stationPositions, 3));
    stationGeom.setAttribute('color', new THREE.BufferAttribute(stationColors, 3));
    const stations = new THREE.Points(
      stationGeom,
      fovAware(new THREE.PointsMaterial({
        size: pointSize * 2.2,
        map: createCircleTexture(),
        vertexColors: true,
        alphaTest: 0.5,
        depthTest: false
      }))
    );
    stations.renderOrder = 11;
    stations.raycast = () => {};
    group.add(stations);

    const marker = (p: Point3DData, color: number) => {
      const mesh = new THREE.Mesh(
        new THREE.SphereGeometry(2, 20, 20),
        new THREE.MeshBasicMaterial({ color, depthTest: false })
      );
      mesh.renderOrder = 12;
      mesh.position.set(p.x, p.y, p.z);
      mesh.raycast = () => {};
      group.add(mesh);
    };
    marker(trajectory[0], 0xd4d4d8);
    marker(trajectory[trajectory.length - 1], 0xff4d4f);

    const center = trajectory.reduce((acc, p) => acc.add(new THREE.Vector3(p.x, p.y, p.z)), new THREE.Vector3());
    // Centraliza só ao abrir a trajetória de um vídeo novo, não a cada atualização dos pontos
    const key = `trajetoria:${trajectory[0].id}:${trajectory[trajectory.length - 1].id}:${trajectory.length}`;
    if (key !== lastAutoFocusRef.current) {
      lastAutoFocusRef.current = key;
      targetCameraTargetRef.current = center.divideScalar(trajectory.length);
    }
  }, [trajectory]);

  // Pedaço da trajetória em volta do trecho em foco (selecionado ou sob o mouse na lista): aceso e mais grosso,
  // enquanto o resto da linha recua
  useEffect(() => {
    const group = trajectoryGroupRef.current;
    const base = trajectoryLineRef.current;
    const curve = trajectoryCurveRef.current;
    if (trajectoryFocusRef.current && group) {
      group.remove(trajectoryFocusRef.current);
      trajectoryFocusRef.current.geometry.dispose();
      trajectoryFocusRef.current.material.dispose();
      trajectoryFocusRef.current = null;
    }
    const focus = focusPoint ?? selectedPoint;
    const idx = focus && trajectory ? trajectory.findIndex((p) => p.id === focus.id) : -1;
    if (base) base.material.opacity = idx >= 0 ? TRAJECTORY_DIM_OPACITY : TRAJECTORY_OPACITY;
    if (!group || !curve || idx < 0) return;
    const total = curve.positions.length / 3;
    const from = Math.max(0, (idx - FOCUS_RADIUS) * CURVE_SAMPLES);
    const to = Math.min(total - 1, (idx + FOCUS_RADIUS) * CURVE_SAMPLES);
    if (to - from < 1) return;
    const geometry = new LineGeometry();
    geometry.setPositions(curve.positions.slice(from * 3, (to + 1) * 3));
    geometry.setColors(curve.colors.slice(from * 3, (to + 1) * 3));
    const size = rendererRef.current ? rendererRef.current.getSize(new THREE.Vector2()) : new THREE.Vector2(1, 1);
    const material = new LineMaterial({
      linewidth: 3.2,
      vertexColors: true,
      transparent: true,
      opacity: 1,
      depthTest: false,
      depthWrite: false
    });
    material.resolution.set(size.x, size.y);
    const line = new Line2(geometry, material);
    line.renderOrder = 11;
    line.computeLineDistances();
    line.raycast = () => {};
    group.add(line);
    trajectoryFocusRef.current = line;
  }, [focusPoint, selectedPoint, trajectory]);

  useEffect(() => {
    viewShiftTargetRef.current = ((insets?.left ?? 0) - (insets?.right ?? 0)) / 2;
    viewShiftYTargetRef.current = ((insets?.top ?? 0) - (insets?.bottom ?? 0)) / 2;
  }, [insets?.left, insets?.right, insets?.top, insets?.bottom]);

  useEffect(() => {
    if (cameraTarget) targetCameraTargetRef.current = new THREE.Vector3(cameraTarget.x, cameraTarget.y, cameraTarget.z);
  }, [cameraTarget]);

  // Trecho em foco vindo de fora (ex.: linha sob o mouse na lista da trajetória)
  useEffect(() => {
    const hover = hoverGroupRef.current;
    if (!hover) return;
    if (focusPoint) {
      hover.position.set(focusPoint.x, focusPoint.y, focusPoint.z);
      hover.visible = true;
    } else {
      hover.visible = false;
    }
  }, [focusPoint]);

  useEffect(() => {
    const group = selectionGroupRef.current;
    if (!group) return;

    while (group.children.length > 0) {
      const child = group.children[0] as any;
      if (child.geometry) child.geometry.dispose();
      group.remove(child);
    }

    if (!selectedPoint) return;

    const ringGeom = new THREE.RingGeometry(1.6, 2.2, 32);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xfafafa,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.95
    });
    const ring = new THREE.Mesh(ringGeom, ringMat);
    ring.position.set(selectedPoint.x, selectedPoint.y, selectedPoint.z);
    group.add(ring);
  }, [selectedPoint]);


  // Player: liga/desliga o acompanhamento, play/pausa e pulos para um trecho
  const startTour = (index: number) => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    // Mantém mais ou menos a distância em que o usuário estava (nem colado, nem longe demais)
    const dist = camera && controls ? Math.min(110, Math.max(45, camera.position.distanceTo(controls.target) * 0.7)) : 70;
    targetCameraTargetRef.current = null;
    const curve = trajectoryCurveRef.current;
    const s = curve ? arcAtSample(curve.lengths, index * CURVE_SAMPLES) : 0;
    // Direção de onde a câmera olha agora, com uma inclinação confortável (nem rasante, nem de cima)
    const dir = camera && controls ? camera.position.clone().sub(controls.target).normalize() : new THREE.Vector3(0, 0.4, 1).normalize();
    dir.y = Math.min(0.7, Math.max(0.25, dir.y));
    const flat = Math.sqrt(Math.max(1e-6, 1 - dir.y * dir.y) / Math.max(1e-6, dir.x * dir.x + dir.z * dir.z));
    dir.x *= flat;
    dir.z *= flat;
    tourRef.current = { t: index, step: -1, dir: dir.normalize(), dist, last: performance.now(), playing: Boolean(tour?.playing), s, v: 0, orbit: 0, speed: 0, prev: camera ? camera.position.clone() : new THREE.Vector3() };
  };
  useEffect(() => {
    if (!tour?.active) tourRef.current = null;
    else if (!tourRef.current) startTour(tour.seek.index);
  }, [tour?.active]);
  useEffect(() => {
    if (tourRef.current) {
      tourRef.current.playing = Boolean(tour?.playing);
      tourRef.current.last = performance.now();
    }
  }, [tour?.playing]);
  useEffect(() => {
    if (!tour?.active) return;
    if (!tourRef.current) startTour(tour.seek.index);
    else {
      tourRef.current.t = tour.seek.index;
      tourRef.current.step = -1;
    }
  }, [tour?.seek.nonce]);

  // No modo seleção arrastar desenha o retângulo: girar e mover ficam desligados (o zoom continua)
  useEffect(() => {
    const controls = controlsRef.current;
    if (controls) {
      controls.enableRotate = !selectMode;
      controls.enablePan = !selectMode;
    }
    const el = rendererRef.current?.domElement;
    if (el) el.style.cursor = selectMode ? 'crosshair' : '';
  }, [selectMode]);

  return (
    <div className="relative size-full">
      <div ref={mountRef} className="relative size-full outline-none" />
      {selectBox && (
        <div
          className="pointer-events-none absolute rounded-sm border border-accent bg-accent/10"
          style={{
            left: Math.min(selectBox.x0, selectBox.x1),
            top: Math.min(selectBox.y0, selectBox.y1),
            width: Math.abs(selectBox.x1 - selectBox.x0),
            height: Math.abs(selectBox.y1 - selectBox.y0)
          }}
        />
      )}
    </div>
  );
};
