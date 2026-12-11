import React, { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { Point3DData } from './Rag3DCanvas.js';
import { buildTopicCut, type TopicTree } from '../topic-tree.js';
import { formatTimeAgo } from '../space-actions.js';
import { IconButton, Spinner, formatTimestamp } from './ui.js';

// Palavras que aparecem em qualquer fala e não dizem nada sobre a área
const STOP = new Set(
  `a o as os um uma uns umas de da do das dos em na no nas nos por pra pro pras pros para com sem sobre entre até
  que se ou e mas nem então tipo assim aqui ali lá isso esse essa este esta isto aquele aquela aquilo ele ela eles
  elas eu tu você vocês voce voces nós nos gente cara mano meu minha meus minhas seu sua seus suas dele dela deles
  delas nosso nossa não nao sim já ja ainda também tambem muito muita muitos muitas mais menos bem mal tá ta tô to
  né ne ai aí aqui agora hoje ontem depois antes sempre nunca quando onde como porque porquê qual quais quem cada
  todo toda todos todas tudo nada algo alguém alguem coisa coisas vez vezes ser estar ter haver fazer ir vir dar ver
  falar dizer foi era são sao é está estava estão tem têm tinha teve vai vou vamos fica ficou pode podia poder quer
  queria sei sabe acho acha olha olhe vem veio deu disse falou fazendo sendo tendo indo mesmo mesma outro outra
  outros outras aquilo daqui dali desse dessa deste desta nesse nessa neste nesta num numa dum duma pelo pela pelos
  pelas ao aos à às lo la le lhe lhes me te mim ti si comigo contigo consigo porra caralho música musica risos aplausos
  the and you that this`.split(/\s+/)
);
const WORDS_SHOWN = 14;

const wordsOf = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !STOP.has(w))
  );

// Em quantos itens do canal cada palavra aparece: calculado uma vez por lista de pontos
const globalCounts = new WeakMap<Point3DData[], { counts: Map<string, number>; total: number }>();
function channelCounts(points: Point3DData[]) {
  let hit = globalCounts.get(points);
  if (!hit) {
    const counts = new Map<string, number>();
    for (const p of points) for (const w of wordsOf(p.text)) counts.set(w, (counts.get(w) ?? 0) + 1);
    hit = { counts, total: points.length };
    globalCounts.set(points, hit);
  }
  return hit;
}

/** Palavras bem mais comuns na área do que no canal todo (razão de frequências, com suavização) */
function distinctiveWords(selection: Point3DData[], all: Point3DData[]) {
  const { counts, total } = channelCounts(all);
  const local = new Map<string, number>();
  for (const p of selection) for (const w of wordsOf(p.text)) local.set(w, (local.get(w) ?? 0) + 1);
  const minHits = Math.max(2, Math.ceil(selection.length * 0.03));
  return [...local]
    .filter(([, n]) => n >= minHits)
    .map(([w, n]) => {
      const ratio = (n + 0.5) / (selection.length + 1) / (((counts.get(w) ?? 0) + 0.5) / (total + 1));
      return { w, n, score: Math.log(ratio) * Math.log1p(n) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, WORDS_SHOWN);
}

const rgb = (c: [number, number, number]) => `rgb(${c.map((v) => Math.round(v * 255)).join(' ')})`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

interface Props {
  selection: Point3DData[];
  allPoints: Point3DData[];
  byVideo: boolean;
  topicTree: TopicTree | null;
  topicCount: number;
  onClose: () => void;
  onPickPoint: (p: Point3DData) => void;
  onOpenVideo: (videoId: string) => void;
}

export const SpaceSelectionPanel: React.FC<Props> = ({
  selection,
  allPoints,
  byVideo,
  topicTree,
  topicCount,
  onClose,
  onPickPoint,
  onOpenVideo
}) => {
  const unit = byVideo ? 'vídeos' : 'trechos';
  const ids = useMemo(() => new Set(selection.map((p) => p.id)), [selection]);

  const videos = useMemo(() => {
    const byId = new Map<string, { title: string; n: number }>();
    for (const p of selection) {
      const v = byId.get(p.videoId) ?? { title: p.videoTitle, n: 0 };
      v.n += 1;
      byId.set(p.videoId, v);
    }
    return [...byId].sort((a, b) => b[1].n - a[1].n);
  }, [selection]);

  const period = useMemo(() => {
    const dated = selection.filter((p) => p.recency !== undefined && p.timeAgo);
    if (!dated.length) return null;
    const sorted = [...dated].sort((a, b) => a.recency! - b.recency!);
    return { oldest: formatTimeAgo(sorted[0].timeAgo), newest: formatTimeAgo(sorted[sorted.length - 1].timeAgo) };
  }, [selection]);

  const topics = useMemo(() => {
    if (!topicTree) return null;
    const cut = buildTopicCut(topicTree, Math.min(topicCount, topicTree.leaves), allPoints);
    const counts = new Map<number, number>();
    allPoints.forEach((p, i) => {
      const c = cut.clusterOfPoint[i];
      if (c >= 0 && ids.has(p.id)) counts.set(c, (counts.get(c) ?? 0) + 1);
    });
    return [...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([c, n]) => ({ cluster: cut.clusters[c], share: n / selection.length }));
  }, [topicTree, topicCount, allPoints, ids, selection.length]);

  // Os mais perto do centro da área: dão uma ideia do que ela tem de típico
  const typical = useMemo(() => {
    const c = selection.reduce((acc, p) => [acc[0] + p.x, acc[1] + p.y, acc[2] + p.z], [0, 0, 0]).map((v) => v / selection.length);
    return [...selection]
      .sort((a, b) => Math.hypot(a.x - c[0], a.y - c[1], a.z - c[2]) - Math.hypot(b.x - c[0], b.y - c[1], b.z - c[2]))
      .slice(0, 4);
  }, [selection]);

  // Palavras: a contagem do canal inteiro leva um instante na primeira vez; não trava a abertura do painel
  const [words, setWords] = useState<Array<{ w: string; n: number }> | null>(null);
  useEffect(() => {
    setWords(null);
    const timer = setTimeout(() => setWords(distinctiveWords(selection, allPoints)), 30);
    return () => clearTimeout(timer);
  }, [selection, allPoints]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-line p-3 pb-2.5">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <span className="text-[11px] font-semibold tracking-wider text-accent uppercase">Seleção</span>
            <p className="mt-1.5 text-sm font-medium text-fg">
              {selection.length.toLocaleString('pt-BR')} {unit}
              {!byVideo && (
                <span className="font-normal text-fg-3">
                  {' '}
                  de {videos.length.toLocaleString('pt-BR')} {videos.length === 1 ? 'vídeo' : 'vídeos'}
                </span>
              )}
            </p>
            {period && (
              <p className="mt-0.5 text-[11px] text-fg-4">
                {period.oldest === period.newest ? `publicados ${period.newest}` : `de ${period.oldest} até ${period.newest}`}
              </p>
            )}
          </div>
          <IconButton onClick={onClose} title="Limpar seleção" className="-mt-1 -mr-1">
            <X size={15} />
          </IconButton>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        {topics && topics.length > 0 && (
          <section>
            <h4 className="mb-1.5 text-[10px] font-medium tracking-wider text-fg-4 uppercase">Temas</h4>
            <ul className="space-y-1">
              {topics.map(({ cluster, share }) => (
                <li key={cluster.node.id} className="flex items-center gap-2 text-xs">
                  <span className="size-2 shrink-0 rounded-full" style={{ background: rgb(cluster.color) }} />
                  <span className="min-w-0 flex-1 truncate text-fg-2">{cluster.node.keywords.slice(0, 3).join(' · ')}</span>
                  <span className="font-mono text-[11px] text-fg-4 tabular-nums">{pct(share)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section>
          <h4 className="mb-1.5 text-[10px] font-medium tracking-wider text-fg-4 uppercase">Palavras que marcam a área</h4>
          {words === null ? (
            <Spinner className="size-3 text-fg-4" />
          ) : words.length ? (
            <div className="flex flex-wrap gap-1">
              {words.map(({ w, n }) => (
                <span key={w} title={`em ${n} ${unit}`} className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[11px] text-fg-2">
                  {w}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-xs text-fg-4">Nenhuma palavra se destaca do resto do canal.</p>
          )}
        </section>

        {!byVideo && (
          <section>
            <h4 className="mb-1.5 text-[10px] font-medium tracking-wider text-fg-4 uppercase">Vídeos com mais trechos aqui</h4>
            <ul>
              {videos.slice(0, 6).map(([videoId, v]) => (
                <li key={videoId}>
                  <button
                    type="button"
                    onClick={() => onOpenVideo(videoId)}
                    title="Ver a trajetória do vídeo"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-white/[0.04]"
                  >
                    <span className="min-w-0 flex-1 truncate text-fg-2">{v.title}</span>
                    <span className="font-mono text-[11px] text-fg-4 tabular-nums">{v.n}</span>
                  </button>
                </li>
              ))}
            </ul>
            {videos.length > 6 && <p className="mt-0.5 px-1.5 text-[11px] text-fg-4">e mais {videos.length - 6}</p>}
          </section>
        )}

        <section>
          <h4 className="mb-1.5 text-[10px] font-medium tracking-wider text-fg-4 uppercase">
            {byVideo ? 'Vídeos típicos da área' : 'Trechos típicos da área'}
          </h4>
          <ul className="space-y-1">
            {typical.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => onPickPoint(p)}
                  className="w-full cursor-pointer rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-white/[0.04]"
                >
                  <span className="flex items-center gap-2 text-[11px]">
                    <span className="min-w-0 flex-1 truncate text-fg-3">{p.videoTitle}</span>
                    {!byVideo && <span className="font-mono text-accent tabular-nums">{formatTimestamp(p.startSeconds)}</span>}
                  </span>
                  {p.text && <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-fg-3">{p.text}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
};
