import { buildTopicCut, cutTree, topicColor, type TopicCut, type TopicNode, type TopicTree } from './topic-tree.js';
import type { Point3DData } from './components/Rag3DCanvas.js';

export type ActionId =
  // Tema: descobertas
  | 'maior-tema'
  | 'menor-tema'
  | 'tema-isolado'
  | 'temas-distantes'
  | 'temas-parecidos'
  | 'tema-cresceu'
  | 'tema-sumiu'
  | 'tema-antigo'
  | 'tema-recente'
  // Tema: explorar
  | 'ponte'
  | 'volta'
  | 'mergulho'
  | 'antes-agora'
  // Vídeo
  | 'ecletico'
  | 'focado'
  | 'video-central'
  | 'video-estranho'
  | 'gemeos'
  | 'video'
  // Trecho
  | 'trecho-central'
  | 'trecho-estranho'
  | 'vizinho'
  // Busca
  | 'busca';

export type SpaceLevel = 'trechos' | 'videos';
export type ActionCategory = 'Tema' | 'Vídeo' | 'Trecho' | 'Busca';
/** Descoberta: um fato do canal, sempre a mesma resposta. Explorar: sorteio, com "de novo". */
export type ActionKind = 'descoberta' | 'explorar';

export interface ActionDef {
  id: ActionId;
  category: ActionCategory;
  kind: ActionKind;
  label: string;
  description: string;
  needsTopics?: boolean;
  /** Como a ação aparece no nível de vídeos; `false` esconde a ação nesse nível */
  videos?: Partial<Pick<ActionDef, 'category' | 'label' | 'description'>> | false;
}

const T = (id: ActionId, kind: ActionKind, label: string, description: string, videos?: ActionDef['videos']): ActionDef => ({
  id,
  category: 'Tema',
  kind,
  label,
  description,
  needsTopics: true,
  videos
});

export const SPACE_ACTIONS: ActionDef[] = [
  T('maior-tema', 'descoberta', 'Maior tema', 'O assunto de que o canal mais fala'),
  T('menor-tema', 'descoberta', 'Menor tema', 'O assunto de que o canal menos fala'),
  T('tema-isolado', 'descoberta', 'Tema mais isolado', 'O assunto mais distante de todos os outros'),
  T('temas-distantes', 'descoberta', 'Temas mais distantes', 'Os 2 assuntos que menos têm a ver um com o outro'),
  T('temas-parecidos', 'descoberta', 'Temas mais parecidos', 'Os 2 assuntos mais próximos entre si'),
  T('tema-cresceu', 'descoberta', 'Tema que mais cresceu', 'O que ganhou mais espaço nos vídeos recentes'),
  T('tema-sumiu', 'descoberta', 'Tema que sumiu', 'O que mais perdeu espaço nos vídeos recentes'),
  T('tema-antigo', 'descoberta', 'Tema mais antigo', 'O assunto mais concentrado nos primeiros vídeos'),
  T('tema-recente', 'descoberta', 'Tema mais recente', 'O assunto mais concentrado nos últimos vídeos'),
  T('ponte', 'explorar', 'Ponte aleatória', 'Um trecho típico de cada um de 2 temas sorteados', {
    description: 'Um vídeo típico de cada um de 2 temas sorteados'
  }),
  T('volta', 'explorar', 'Volta pelos temas', 'Um trecho típico de cada tema, na ordem do menor caminho', {
    description: 'Um vídeo típico de cada tema, na ordem do menor caminho'
  }),
  T('mergulho', 'explorar', 'Mergulho', 'Um trecho de um assunto geral e um do micro-tema lá dentro', {
    description: 'Um vídeo de um assunto geral e um do micro-tema lá dentro'
  }),
  T('antes-agora', 'explorar', 'Antes e agora', 'O trecho típico mais antigo e o mais recente de um tema sorteado', {
    description: 'O vídeo típico mais antigo e o mais recente de um tema sorteado'
  }),

  { id: 'ecletico', category: 'Vídeo', kind: 'descoberta', label: 'Mais eclético', description: 'O vídeo que passa por mais temas', needsTopics: true },
  { id: 'focado', category: 'Vídeo', kind: 'descoberta', label: 'Mais focado', description: 'O vídeo que fica num tema só', needsTopics: true },
  { id: 'video-central', category: 'Vídeo', kind: 'descoberta', label: 'Vídeo que resume o canal', description: 'O mais parecido com a média de tudo o que o canal fala', needsTopics: true },
  { id: 'video-estranho', category: 'Vídeo', kind: 'descoberta', label: 'Vídeo mais estranho', description: 'O que menos se parece com os temas do canal', needsTopics: true },
  { id: 'gemeos', category: 'Vídeo', kind: 'descoberta', label: 'Vídeos gêmeos', description: 'Os 2 vídeos mais parecidos do canal', needsTopics: true },
  {
    id: 'video',
    category: 'Vídeo',
    kind: 'explorar',
    label: 'Vídeo aleatório',
    description: 'Os 2 momentos mais diferentes de um vídeo sorteado',
    videos: { description: 'Sorteia um vídeo e abre o card dele' }
  },

  { id: 'trecho-central', category: 'Trecho', kind: 'descoberta', label: 'Trecho com a cara do canal', description: 'O mais parecido com a média de tudo o que o canal fala', videos: false },
  { id: 'trecho-estranho', category: 'Trecho', kind: 'descoberta', label: 'Trecho mais estranho', description: 'O que menos se parece com qualquer tema do canal', videos: false },
  {
    id: 'vizinho',
    category: 'Trecho',
    kind: 'explorar',
    label: 'Vizinho mais próximo',
    description: 'Um trecho sorteado e o mais parecido com ele, de outro vídeo',
    videos: { category: 'Vídeo', description: 'Um vídeo sorteado e o mais parecido com ele' }
  },

  {
    id: 'busca',
    category: 'Busca',
    kind: 'explorar',
    label: 'X e Y',
    description: 'O trecho que mais fala de cada uma de duas coisas que você escrever',
    videos: { description: 'O vídeo que mais fala de cada uma de duas coisas que você escrever' }
  }
];

/** As ações como aparecem em cada nível do espaço */
export const actionsFor = (level: SpaceLevel): ActionDef[] =>
  SPACE_ACTIONS.flatMap((a) => (level !== 'videos' || a.videos === undefined ? [a] : a.videos === false ? [] : [{ ...a, ...a.videos }]));

type RGB = [number, number, number];

export interface WalkStep {
  id: string;
  label?: string;
  color?: RGB;
  note?: string;
}

/** Grupo de pontos acesos no mapa por uma descoberta */
export interface Highlight {
  ids: string[];
  color: RGB;
  label: string;
  note?: string;
}

/**
 * Resultado de uma ação:
 * - explorar: `steps` (itens ligados por uma linha), ou a trajetória de um vídeo, ou um card
 * - descoberta: `highlight` (grupos acesos, sem linha) + `examples` para ler e `subject` quando é sobre um vídeo
 */
export interface ActionResult {
  title: string;
  detail?: string;
  steps?: WalkStep[];
  highlight?: Highlight[];
  examples?: WalkStep[];
  subject?: { videoId: string };
  videoId?: string;
  selectId?: string;
  /** Rodar de novo daria o mesmo resultado: sem botão "de novo" */
  fixed?: boolean;
}

export interface ActionInput {
  channel: string;
  level: SpaceLevel;
  points: Point3DData[];
  pointById: Map<string, Point3DData>;
  tree: TopicTree | null;
  topicCount: number;
  /** Tema isolado no painel (nó da árvore): vira o ponto de partida das ações de sorteio de tema */
  focusNodeId: number | null;
  tourSize: number;
  from?: string;
  to?: string;
}

const MIN_VIDEO_CHUNKS = 10;
// Temas com menos que esta fração do canal ficam fora das descobertas de tempo (proporções instáveis)
const MIN_TOPIC_SHARE = 0.02;
const ACCENT: RGB = [1, 0.3, 0.31];
const SECOND: RGB = [0.35, 0.7, 1];

const rand = <T,>(items: T[]): T => items[Math.floor(Math.random() * items.length)];
const keywords = (node: TopicNode, n = 2) => node.keywords.slice(0, n).join(' · ');
const topicStep = (node: TopicNode) => ({ label: keywords(node, 3), color: topicColor(node.hue) });
const pct = (x: number) => `${Math.round(x * 100)}%`;
const fmt = (n: number) => n.toLocaleString('pt-BR');

async function post<T>(op: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/rag/3d-actions/${op}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Não foi possível calcular a ação.');
  return data as T;
}

function leavesOf(tree: TopicTree, nodeId: number): number[] {
  const out: number[] = [];
  const stack = [nodeId];
  while (stack.length) {
    const node = tree.nodes[stack.pop()!];
    if (node.children) stack.push(...node.children);
    else out.push(node.id);
  }
  return out;
}

interface Topics {
  tree: TopicTree;
  nodes: TopicNode[];
  cut: TopicCut;
  /** ids dos pontos (do nível atual) de cada tema */
  members: string[][];
}

function topicsOf(input: ActionInput): Topics {
  if (!input.tree) throw new Error('Os temas deste canal ainda não estão prontos.');
  const tree = input.tree;
  const nodes = cutTree(tree, Math.min(input.topicCount, tree.leaves));
  if (nodes.length < 2) throw new Error('O canal tem temas de menos para esta ação.');
  const cut = buildTopicCut(tree, nodes.length, input.points);
  const members: string[][] = nodes.map(() => []);
  input.points.forEach((p, i) => {
    const c = cut.clusterOfPoint[i];
    if (c >= 0) members[c].push(p.id);
  });
  return { tree, nodes, cut, members };
}

/** Índice do tema isolado no corte (se houver), senão um sorteado */
function startTopic(input: ActionInput, nodes: TopicNode[]) {
  const focused = nodes.findIndex((n) => n.id === input.focusNodeId);
  return focused >= 0 ? focused : Math.floor(Math.random() * nodes.length);
}

interface BridgeStep {
  id: string;
  anchor: number | null;
}

async function bridge(input: ActionInput, anchors: Array<Record<string, unknown>>, steps: number) {
  const { path } = await post<{ path: BridgeStep[] }>('bridge', { channel: input.channel, level: input.level, anchors, steps });
  return path;
}

async function geometry(input: ActionInput, tree: TopicTree, nodes: TopicNode[]) {
  return post<{ distances: number[][]; representatives: string[] }>('geometry', {
    channel: input.channel,
    level: input.level,
    groups: nodes.map((n) => leavesOf(tree, n.id))
  });
}

/** Ordem que visita todos os temas com o menor caminho (vizinho mais próximo de cada início + 2-opt) */
function shortestOrder(d: number[][]): number[] {
  const n = d.length;
  const length = (order: number[]) => order.slice(1).reduce((sum, v, i) => sum + d[order[i]][v], 0);
  let best: number[] = [];
  for (let start = 0; start < n; start++) {
    const order = [start];
    const left = new Set([...Array(n).keys()].filter((i) => i !== start));
    while (left.size) {
      const last = order[order.length - 1];
      const next = [...left].reduce((a, b) => (d[last][a] <= d[last][b] ? a : b));
      order.push(next);
      left.delete(next);
    }
    if (!best.length || length(order) < length(best)) best = order;
  }
  for (let improved = true; improved; ) {
    improved = false;
    for (let i = 0; i < n - 1; i++) {
      for (let j = i + 1; j < n; j++) {
        const candidate = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
        if (length(candidate) < length(best) - 1e-9) {
          best = candidate;
          improved = true;
        }
      }
    }
  }
  return best;
}

/** Distribuição dos trechos de cada vídeo pelos temas do corte atual */
function videoTopicMix(tree: TopicTree, nodes: TopicNode[]) {
  const leafToCluster = new Int32Array(tree.leaves).fill(-1);
  nodes.forEach((node, i) => leavesOf(tree, node.id).forEach((leaf) => (leafToCluster[leaf] = i)));
  return Object.entries(tree.videoLeaves ?? {}).map(([videoId, histogram]) => {
    const counts = new Map<number, number>();
    let total = 0;
    for (const [leaf, n] of histogram) {
      const cluster = leafToCluster[leaf];
      if (cluster < 0) continue;
      counts.set(cluster, (counts.get(cluster) ?? 0) + n);
      total += n;
    }
    let entropy = 0;
    let main = 0;
    counts.forEach((n) => {
      const p = n / total;
      entropy -= p * Math.log(p);
      main = Math.max(main, p);
    });
    const topics = [...counts.values()].filter((n) => n / total >= 0.1).length;
    return { videoId, total, entropy, main, topics };
  });
}

const formatTimestampLabel = (seconds: number) => {
  const m = Math.floor(seconds / 60);
  const h = Math.floor(m / 60);
  const ss = String(Math.floor(seconds % 60)).padStart(2, '0');
  return h ? `em ${h}:${String(m % 60).padStart(2, '0')}:${ss}` : `em ${m}:${ss}`;
};

export async function runSpaceAction(id: ActionId, input: ActionInput): Promise<ActionResult> {
  const { channel, level } = input;
  const byVideo = level === 'videos';
  const unit = byVideo ? 'vídeo' : 'trecho';
  type Scored = { id: string; score: number };

  const topicHighlight = (t: Topics, i: number): Highlight => ({
    ids: t.members[i],
    color: topicColor(t.nodes[i].hue),
    label: keywords(t.nodes[i], 3),
    note: `${fmt(t.members[i].length)} ${unit}s`
  });
  const topicExample = (t: Topics, reps: string[], i: number): WalkStep => ({ id: reps[i], ...topicStep(t.nodes[i]) });

  /** Pontos de um vídeo no nível atual; no nível de trechos, agrupados pelo tema de cada trecho */
  const videoHighlight = (videoId: string, t: Topics | null): Highlight[] => {
    if (byVideo) return [{ ids: [videoId], color: ACCENT, label: input.pointById.get(videoId)?.videoTitle ?? 'vídeo' }];
    const groups = new Map<number, string[]>();
    input.points.forEach((p, i) => {
      if (p.videoId !== videoId) return;
      const c = t ? t.cut.clusterOfPoint[i] : -1;
      groups.set(c, [...(groups.get(c) ?? []), p.id]);
    });
    return [...groups]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([c, ids]) => ({
        ids,
        color: t && c >= 0 ? topicColor(t.nodes[c].hue) : ACCENT,
        label: t && c >= 0 ? keywords(t.nodes[c], 3) : 'sem tema',
        note: `${ids.length} ${ids.length === 1 ? 'trecho' : 'trechos'}`
      }));
  };

  // Nível de trechos: os 2 momentos mais diferentes de um vídeo, na ordem em que aparecem
  const spreadOf = async (videoId: string) => {
    const { items } = await post<{ items: Scored[] }>('spread', { channel, id: videoId });
    const points = items.map((it) => input.pointById.get(it.id)).filter((p): p is Point3DData => Boolean(p));
    if (points.length < 2) throw new Error('Esse vídeo tem trechos de menos.');
    return points.sort((a, b) => a.startSeconds - b.startSeconds).map((p) => ({ id: p.id, label: formatTimestampLabel(p.startSeconds) }));
  };

  /** Proporção de cada tema entre os itens recentes (último quarto das datas) e entre os anteriores */
  const topicTimeline = (t: Topics) => {
    const dated = input.points.map((p, i) => ({ r: p.recency, c: t.cut.clusterOfPoint[i] })).filter((d) => d.r !== undefined && d.c >= 0);
    if (dated.length < 20) throw new Error('Os vídeos do canal ainda não têm data.');
    const sorted = dated.map((d) => d.r!).sort((a, b) => a - b);
    const cutoff = sorted[Math.floor(sorted.length * 0.75)];
    const recent = new Array(t.nodes.length).fill(0);
    const older = new Array(t.nodes.length).fill(0);
    const recencies: number[][] = t.nodes.map(() => []);
    for (const d of dated) {
      (d.r! >= cutoff ? recent : older)[d.c] += 1;
      recencies[d.c].push(d.r!);
    }
    const nRecent = recent.reduce((a, b) => a + b, 0) || 1;
    const nOlder = older.reduce((a, b) => a + b, 0) || 1;
    return {
      big: t.nodes.map((_, i) => recencies[i].length >= dated.length * MIN_TOPIC_SHARE),
      shareRecent: recent.map((n) => n / nRecent),
      shareOlder: older.map((n) => n / nOlder),
      median: recencies.map((rs) => [...rs].sort((a, b) => a - b)[Math.floor(rs.length / 2)] ?? 0.5)
    };
  };
  const pickBy = (candidates: number[], score: (i: number) => number) => candidates.reduce((a, b) => (score(b) > score(a) ? b : a));
  /** A data ("há 5 anos") do item do tema mais perto de uma recência */
  const whenAt = (t: Topics, i: number, recency: number) => {
    let best: Point3DData | null = null;
    input.points.forEach((p, k) => {
      if (t.cut.clusterOfPoint[k] !== i || p.recency === undefined || !p.timeAgo) return;
      if (!best || Math.abs(p.recency - recency) < Math.abs(best.recency! - recency)) best = p;
    });
    return best ? formatTimeAgo((best as Point3DData).timeAgo) : '';
  };

  switch (id) {
    // ---- Tema: descobertas ------------------------------------------------------
    case 'maior-tema':
    case 'menor-tema': {
      const t = topicsOf(input);
      const sizes = t.members.map((m) => m.length);
      const total = sizes.reduce((a, b) => a + b, 0) || 1;
      const i = pickBy([...sizes.keys()], (k) => (id === 'maior-tema' ? sizes[k] : -sizes[k]));
      const { representatives } = await geometry(input, t.tree, t.nodes);
      return {
        title: keywords(t.nodes[i], 3),
        detail: `${fmt(sizes[i])} ${unit}s · ${pct(sizes[i] / total)} do canal`,
        highlight: [topicHighlight(t, i)],
        examples: [topicExample(t, representatives, i)],
        fixed: true
      };
    }

    case 'tema-isolado': {
      const t = topicsOf(input);
      const { distances, representatives } = await geometry(input, t.tree, t.nodes);
      const isolation = distances.map((row, i) => row.reduce((s, v, j) => (j === i ? s : s + v), 0) / (row.length - 1));
      const i = pickBy([...t.nodes.keys()], (k) => isolation[k]);
      const nearest = pickBy([...t.nodes.keys()].filter((k) => k !== i), (k) => -distances[i][k]);
      return {
        title: keywords(t.nodes[i], 3),
        detail: `distância média ${isolation[i].toFixed(2)} dos outros temas · o mais perto é ${keywords(t.nodes[nearest])}, a ${distances[i][nearest].toFixed(2)}`,
        highlight: [topicHighlight(t, i)],
        examples: [topicExample(t, representatives, i)],
        fixed: true
      };
    }

    case 'temas-distantes':
    case 'temas-parecidos': {
      const t = topicsOf(input);
      const { distances, representatives } = await geometry(input, t.tree, t.nodes);
      let best: [number, number] = [0, 1];
      for (let i = 0; i < t.nodes.length; i++) {
        for (let j = i + 1; j < t.nodes.length; j++) {
          const better = id === 'temas-distantes' ? distances[i][j] > distances[best[0]][best[1]] : distances[i][j] < distances[best[0]][best[1]];
          if (better) best = [i, j];
        }
      }
      const [a, b] = best;
      return {
        title: `${keywords(t.nodes[a])} ↔ ${keywords(t.nodes[b])}`,
        detail: `os 2 temas ${id === 'temas-distantes' ? 'mais distantes' : 'mais parecidos'} · distância ${distances[a][b].toFixed(2)}`,
        highlight: [topicHighlight(t, a), topicHighlight(t, b)],
        examples: [topicExample(t, representatives, a), topicExample(t, representatives, b)],
        fixed: true
      };
    }

    case 'tema-cresceu':
    case 'tema-sumiu': {
      const t = topicsOf(input);
      const tl = topicTimeline(t);
      const candidates = [...t.nodes.keys()].filter((k) => tl.big[k]);
      const growth = (k: number) => tl.shareRecent[k] - tl.shareOlder[k];
      const i = pickBy(candidates, (k) => (id === 'tema-cresceu' ? growth(k) : -growth(k)));
      const { representatives } = await geometry(input, t.tree, t.nodes);
      return {
        title: keywords(t.nodes[i], 3),
        detail: `${pct(tl.shareRecent[i])} dos ${unit}s recentes, contra ${pct(tl.shareOlder[i])} dos anteriores`,
        highlight: [topicHighlight(t, i)],
        examples: [topicExample(t, representatives, i)],
        fixed: true
      };
    }

    case 'tema-antigo':
    case 'tema-recente': {
      const t = topicsOf(input);
      const tl = topicTimeline(t);
      const candidates = [...t.nodes.keys()].filter((k) => tl.big[k]);
      const i = pickBy(candidates, (k) => (id === 'tema-recente' ? tl.median[k] : -tl.median[k]));
      const when = whenAt(t, i, tl.median[i]);
      const { representatives } = await geometry(input, t.tree, t.nodes);
      return {
        title: keywords(t.nodes[i], 3),
        detail: when ? `metade dos ${unit}s dele é de ${when} ou ${id === 'tema-recente' ? 'depois' : 'antes'}` : undefined,
        highlight: [topicHighlight(t, i)],
        examples: [topicExample(t, representatives, i)],
        fixed: true
      };
    }

    // ---- Tema: explorar ---------------------------------------------------------
    case 'ponte': {
      const t = topicsOf(input);
      const a = startTopic(input, t.nodes);
      const b = rand([...t.nodes.keys()].filter((i) => i !== a));
      const pair = [t.nodes[a], t.nodes[b]];
      const { representatives } = await geometry(input, t.tree, pair);
      return {
        title: `${keywords(pair[0])} ↔ ${keywords(pair[1])}`,
        steps: representatives.map((rid, k) => ({ id: rid, ...topicStep(pair[k]) }))
      };
    }

    case 'volta': {
      const t = topicsOf(input);
      const size = Math.min(input.tourSize, t.nodes.length);
      const first = startTopic(input, t.nodes);
      const others = [...t.nodes.keys()].filter((i) => i !== first).sort(() => Math.random() - 0.5);
      const chosen = [first, ...others.slice(0, size - 1)].map((i) => t.nodes[i]);
      const { distances, representatives } = await geometry(input, t.tree, chosen);
      const order = shortestOrder(distances);
      return {
        title: order.map((i) => chosen[i].keywords[0]).join(' → '),
        detail: `${chosen.length} temas sorteados`,
        steps: order.map((i) => ({ id: representatives[i], ...topicStep(chosen[i]) }))
      };
    }

    case 'mergulho': {
      const t = topicsOf(input);
      const { tree } = t;
      const parent = new Map<number, number>();
      tree.nodes.forEach((n) => n.children?.forEach((c) => parent.set(c, n.id)));
      // Folha sorteada pelo tamanho dentro do tema de partida; o topo é o ramo logo abaixo da raiz
      const leaves = leavesOf(tree, t.nodes[startTopic(input, t.nodes)].id);
      const weights = leaves.map((l) => tree.nodes[l].size);
      let r = Math.random() * weights.reduce((a, b) => a + b, 0);
      const leaf = leaves.find((_, i) => (r -= weights[i]) <= 0) ?? leaves[0];
      let top = leaf;
      while (parent.has(top) && parent.get(top) !== tree.root) top = parent.get(top)!;
      if (top === leaf) throw new Error('Este tema não tem subníveis para mergulhar.');
      const nodes = [tree.nodes[top], tree.nodes[leaf]];
      const { representatives } = await geometry(input, tree, nodes);
      return {
        title: `${keywords(nodes[0])} → ${keywords(nodes[1])}`,
        detail: 'do assunto geral ao micro-tema',
        steps: representatives.map((rid, k) => ({ id: rid, ...topicStep(nodes[k]), note: k === 0 ? 'geral' : 'micro-tema' }))
      };
    }

    case 'antes-agora': {
      const t = topicsOf(input);
      const node = t.nodes[startTopic(input, t.nodes)];
      const { items } = await post<{ items: Scored[] }>('typical', { channel, level, leaves: leavesOf(t.tree, node.id), limit: 300 });
      // Entre os mais típicos do tema, o mais antigo e o mais recente
      const dated = items
        .map((it) => input.pointById.get(it.id))
        .filter((p): p is Point3DData => p?.recency !== undefined)
        .slice(0, 60)
        .sort((a, b) => a.recency! - b.recency!);
      if (dated.length < 2) throw new Error('Os vídeos deste tema ainda não têm data.');
      return {
        title: keywords(node, 3),
        steps: [dated[0], dated[dated.length - 1]].map((p) => ({ id: p.id, label: p.timeAgo ? formatTimeAgo(p.timeAgo) : undefined }))
      };
    }

    // ---- Vídeo ------------------------------------------------------------------
    case 'ecletico':
    case 'focado': {
      const t = topicsOf(input);
      const present = new Set(input.points.map((p) => p.videoId));
      const mix = videoTopicMix(t.tree, t.nodes).filter((v) => v.total >= MIN_VIDEO_CHUNKS && present.has(v.videoId));
      if (!mix.length) throw new Error('Nenhum vídeo com trechos suficientes.');
      const best = mix.reduce((a, b) =>
        id === 'ecletico'
          ? b.entropy > a.entropy
            ? b
            : a
          : b.entropy < a.entropy || (b.entropy === a.entropy && b.total > a.total)
            ? b
            : a
      );
      return {
        title: '',
        detail: `passa por ${best.topics} ${best.topics === 1 ? 'tema' : 'temas'} · ${pct(best.main)} no principal`,
        highlight: videoHighlight(best.videoId, t),
        subject: { videoId: best.videoId },
        fixed: true
      };
    }

    case 'video-central':
    case 'video-estranho': {
      const t = input.tree ? topicsOf(input) : null;
      const { items } = await post<{ items: Scored[] }>(id === 'video-central' ? 'central' : 'outliers', { channel, level: 'videos', limit: 1 });
      const videoId = items[0]?.id;
      if (!videoId) throw new Error('Não achei o vídeo.');
      return {
        title: '',
        highlight: videoHighlight(videoId, t),
        subject: { videoId },
        fixed: true
      };
    }

    case 'gemeos': {
      const { pairs } = await post<{
        pairs: Array<{ a: string; b: string; score: number; matches: Array<{ a: string; b: string; score: number }> }>;
      }>('twins', { channel, limit: 1 });
      const pair = pairs[0];
      if (!pair) throw new Error('Não achei vídeos parecidos o bastante.');
      const titleOf = (v: string) =>
        (byVideo ? input.pointById.get(v)?.videoTitle : input.points.find((p) => p.videoId === v)?.videoTitle) ?? 'vídeo';
      const group = (v: string, color: RGB): Highlight => ({
        ids: byVideo ? [v] : input.points.filter((p) => p.videoId === v).map((p) => p.id),
        color,
        label: titleOf(v)
      });
      const match = pair.matches[0];
      return {
        title: `${pct(pair.score)} parecidos`,
        detail: byVideo ? undefined : 'abaixo, o momento em que mais se encontram',
        highlight: [group(pair.a, ACCENT), group(pair.b, SECOND)],
        examples: byVideo ? [{ id: pair.a }, { id: pair.b }] : match ? [{ id: match.a }, { id: match.b, note: pct(match.score) }] : [],
        fixed: true
      };
    }

    case 'video': {
      const counts = new Map<string, number>();
      for (const p of input.points) counts.set(p.videoId, byVideo ? p.chunks ?? 0 : (counts.get(p.videoId) ?? 0) + 1);
      const videos = [...counts].filter(([, n]) => n >= 6).map(([v]) => v);
      if (!videos.length) throw new Error('Nenhum vídeo com trechos suficientes.');
      const videoId = rand(videos);
      if (byVideo) return { title: 'Vídeo aleatório', selectId: videoId };
      const steps = await spreadOf(videoId);
      return { title: input.pointById.get(steps[0].id)!.videoTitle, steps };
    }

    // ---- Trecho -----------------------------------------------------------------
    case 'trecho-central':
    case 'trecho-estranho': {
      const { items } = await post<{ items: Scored[] }>(id === 'trecho-central' ? 'central' : 'outliers', { channel, level: 'trechos', limit: 1 });
      const chunk = items[0] && input.pointById.get(items[0].id);
      if (!chunk) throw new Error('Não achei o trecho.');
      return {
        title: chunk.videoTitle,
        highlight: [{ ids: [chunk.id], color: ACCENT, label: chunk.videoTitle }],
        examples: [{ id: chunk.id }],
        fixed: true
      };
    }

    case 'vizinho': {
      const candidates = input.points.filter((p) => (byVideo ? (p.chunks ?? 0) >= 6 : p.text.length >= 300));
      if (!candidates.length) throw new Error(`Nenhum ${unit} para sortear.`);
      const start = rand(candidates);
      const [closest] = (await post<{ items: Scored[] }>('neighbors', { channel, level, id: start.id, limit: 1 })).items;
      if (!closest) throw new Error(`Esse ${unit} não tem vizinhos.`);
      return {
        title: `${pct(closest.score)} parecidos`,
        steps: [
          { id: start.id, label: `${unit} sorteado` },
          { id: closest.id, label: 'o mais parecido', note: pct(closest.score) }
        ]
      };
    }

    // ---- Busca ------------------------------------------------------------------
    case 'busca': {
      const from = input.from?.trim();
      const to = input.to?.trim();
      if (!from || !to) throw new Error('Escreva as duas coisas.');
      const path = await bridge(input, [{ text: from }, { text: to }], 0);
      return {
        title: `“${from}” e “${to}”`,
        steps: path.map((s) => ({ id: s.id, label: s.anchor === 0 ? `“${from}”` : `“${to}”` })),
        fixed: true
      };
    }
  }
}

const TIME_AGO_UNITS: Record<string, [string, string]> = {
  min: ['minuto', 'minutos'],
  h: ['hora', 'horas'],
  d: ['dia', 'dias'],
  w: ['semana', 'semanas'],
  mo: ['mês', 'meses'],
  y: ['ano', 'anos']
};
/** "5y ago" → "há 5 anos" */
export const formatTimeAgo = (text?: string) => {
  const m = text?.match(/^(\d+)\s*(min|mo|h|d|w|y)\b/);
  if (!m) return text ?? '';
  const n = Number(m[1]);
  return `há ${n} ${TIME_AGO_UNITS[m[2]][n === 1 ? 0 : 1]}`;
};
