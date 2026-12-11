import * as THREE from 'three';

export interface TopicNode {
  id: number;
  size: number;
  height: number;
  children: [number, number] | null;
  /** Posição na roda de cores (0–1); filhos ficam dentro da faixa do pai */
  hue: number;
  keywords: string[];
}

export interface TopicTree {
  leaves: number;
  root: number | null;
  nodes: TopicNode[];
  /** id do trecho → micro-tema (folha) */
  assignments: Record<string, number>;
  /** id do vídeo → [[folha, nº de trechos], …] */
  videoLeaves?: Record<string, Array<[number, number]>>;
}

export interface TopicCluster {
  node: TopicNode;
  color: [number, number, number];
  /** Centro dos pontos do tema no espaço 3D */
  center: [number, number, number];
  count: number;
}

export interface TopicCut {
  clusters: TopicCluster[];
  /** Índice do tema de cada ponto (alinhado com `points`); -1 = trecho ainda sem tema */
  clusterOfPoint: Int32Array;
}

export function topicColor(hue: number): [number, number, number] {
  const c = new THREE.Color().setHSL(hue, 0.7, 0.56);
  return [c.r, c.g, c.b];
}

/** Corta a árvore em `k` temas: divide sempre o nó mais heterogêneo (maior altura Ward) */
export function cutTree(tree: TopicTree, k: number): TopicNode[] {
  if (tree.root === null) return [];
  const cut = [tree.nodes[tree.root]];
  while (cut.length < k) {
    let best = -1;
    cut.forEach((n, i) => {
      if (n.children && (best < 0 || n.height > cut[best].height)) best = i;
    });
    if (best < 0) break;
    const [a, b] = cut[best].children!;
    cut.splice(best, 1, tree.nodes[a], tree.nodes[b]);
  }
  return cut;
}

export function buildTopicCut(
  tree: TopicTree,
  k: number,
  points: Array<{ id: string; videoId: string; x: number; y: number; z: number }>
): TopicCut {
  const cutNodes = cutTree(tree, k);
  const leafToCluster = new Int32Array(tree.leaves).fill(-1);
  cutNodes.forEach((node, clusterIdx) => {
    const stack = [node.id];
    while (stack.length) {
      const current = tree.nodes[stack.pop()!];
      if (current.children) stack.push(...current.children);
      else leafToCluster[current.id] = clusterIdx;
    }
  });

  const coords = cutNodes.map(() => ({ x: [] as number[], y: [] as number[], z: [] as number[] }));
  const clusterOfPoint = new Int32Array(points.length).fill(-1);
  // Ponto de vídeo inteiro: fica no tema (do corte atual) que reúne mais trechos dele
  const videoCluster = (videoId: string) => {
    const histogram = tree.videoLeaves?.[videoId];
    if (!histogram) return -1;
    const votes = new Map<number, number>();
    for (const [leaf, n] of histogram) {
      const cluster = leafToCluster[leaf];
      votes.set(cluster, (votes.get(cluster) ?? 0) + n);
    }
    let best = -1;
    let bestVotes = 0;
    votes.forEach((n, cluster) => {
      if (n > bestVotes) [best, bestVotes] = [cluster, n];
    });
    return best;
  };

  points.forEach((p, i) => {
    const leaf = tree.assignments[p.id];
    const cluster = leaf !== undefined ? leafToCluster[leaf] : videoCluster(p.videoId);
    if (cluster < 0) return;
    clusterOfPoint[i] = cluster;
    coords[cluster].x.push(p.x);
    coords[cluster].y.push(p.y);
    coords[cluster].z.push(p.z);
  });

  // Mediana em vez de média: um tema espalhado em duas regiões não fica com o rótulo no vazio entre elas
  const median = (values: number[]) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] ?? 0;
  };

  return {
    clusterOfPoint,
    clusters: cutNodes.map((node, i) => ({
      node,
      color: topicColor(node.hue),
      center: [median(coords[i].x), median(coords[i].y), median(coords[i].z)],
      count: coords[i].x.length
    }))
  };
}
