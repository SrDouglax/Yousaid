import React from 'react';
import { motion } from 'motion/react';
import { Boxes, Cloudy, Orbit, Palette, Search } from 'lucide-react';
import type { ColorMode, FogStyle } from './Rag3DCanvas.js';
import type { TopicCut } from '../topic-tree.js';
import { Segmented, Spinner, cx } from './ui.js';

export type LayoutKind = 'semantico' | 'local' | 'global' | 'ajuste' | 'linear' | 'tempo';
export const LAYOUT_KINDS: readonly LayoutKind[] = ['semantico', 'local', 'global', 'linear', 'tempo', 'ajuste'];

/**
 * Ajuste manual do mapa: posição contínua na grade pré-calculada (vizinhança × compactação).
 * `n` vai de 0 ao último índice de vizinhos, `d` de 0 (solto) ao último índice de compactação.
 */
export interface LayoutTuning {
  n: number;
  d: number;
}

export interface LayoutGrid {
  neighbors: number[];
  minDists: number[];
  ready: string[];
  total: number;
  computing: boolean;
}

export const gridKind = (neighbors: number, minDist: number) => `umap-${neighbors}-${minDist}`;

/** Valor aproximado na posição contínua (vizinhos interpolados em escala log, como o efeito deles) */
function gridValue(values: number[], pos: number, log = false) {
  const i = Math.floor(pos);
  const t = pos - i;
  const a = values[Math.min(i, values.length - 1)];
  const b = values[Math.min(i + 1, values.length - 1)];
  return log ? Math.exp(Math.log(a) * (1 - t) + Math.log(b) * t) : a * (1 - t) + b * t;
}
export type SettingsTab = 'layout' | 'cores' | 'temas' | 'busca' | 'cena';
export const SETTINGS_TABS: readonly SettingsTab[] = ['layout', 'cores', 'temas', 'busca', 'cena'];
export type Period = 'todos' | '50' | '25' | '10';
export const PERIODS: readonly Period[] = ['todos', '50', '25', '10'];
/** Período → recência mínima (0 = mais antigo do canal, 1 = mais recente) */
export const PERIOD_MIN_RECENCY: Record<Period, number> = { todos: 0, '50': 0.5, '25': 0.75, '10': 0.9 };

const LAYOUTS: Array<{ value: LayoutKind; label: string; description: string; slow?: boolean }> = [
  { value: 'semantico', label: 'Mapa semântico', description: 'Assuntos parecidos ficam perto. Equilíbrio entre detalhe e visão geral.' },
  { value: 'local', label: 'Detalhe fino', description: 'Separa subtemas em grupos nítidos; a distância entre grupos distantes diz pouco.', slow: true },
  { value: 'global', label: 'Visão geral', description: 'Preserva a distância entre grandes assuntos; os grupos ficam mais difusos.', slow: true },
  { value: 'linear', label: 'Eixos de variação', description: 'As três direções em que o conteúdo mais varia. Sem distorção, porém menos agrupado.' },
  { value: 'tempo', label: 'Linha do tempo', description: 'Antigos à esquerda, recentes à direita; na vertical, o assunto.' },
  {
    value: 'ajuste',
    label: 'Ajuste manual',
    description: 'Você escolhe a vizinhança e a compactação. Pouca vizinhança e muita compactação: mais pontas e ilhas.',
    slow: true
  }
];

const COLOR_MODES: Array<{ value: ColorMode; label: string; description: string }> = [
  { value: 'recent', label: 'Recência', description: 'Vídeos novos brilham, antigos apagam' },
  { value: 'topic', label: 'Tema', description: 'Cor do tema de cada trecho' },
  { value: 'video', label: 'Vídeo', description: 'Uma cor por vídeo' },
  { value: 'cluster', label: 'Altura', description: 'Gradiente pela altura no espaço' }
];

const TABS: Array<{ value: SettingsTab; label: string; icon: React.ReactNode }> = [
  { value: 'layout', label: 'Layout', icon: <Boxes size={14} /> },
  { value: 'cores', label: 'Cores', icon: <Palette size={14} /> },
  { value: 'temas', label: 'Temas', icon: <Cloudy size={14} /> },
  { value: 'busca', label: 'Busca', icon: <Search size={14} /> },
  { value: 'cena', label: 'Cena', icon: <Orbit size={14} /> }
];

const rgb = (c: [number, number, number]) => `rgb(${c.map((v) => Math.round(v * 255)).join(' ')})`;

export interface SpaceSettingsPanelProps {
  tab: SettingsTab;
  onTab: (tab: SettingsTab) => void;
  byVideo: boolean;
  level: 'trechos' | 'videos';
  onLevel: (level: 'trechos' | 'videos') => void;

  layout: LayoutKind;
  onLayout: (layout: LayoutKind) => void;
  loadingLayout: LayoutKind | null;
  tuning: LayoutTuning;
  onTuning: (tuning: LayoutTuning) => void;
  layoutGrid: LayoutGrid | null;

  colorMode: ColorMode;
  onColorMode: (mode: ColorMode) => void;
  period: Period;
  onPeriod: (period: Period) => void;

  fogOn: boolean;
  onFog: (on: boolean) => void;
  topicCount: number;
  maxTopics: number;
  onTopicCount: (count: number) => void;
  loadingTopics: boolean;
  fogStyle: FogStyle;
  onFogIntensity: (percent: number) => void;
  onFogSpread: (spread: number) => void;
  onFogLabels: (labels: FogStyle['labels']) => void;
  topicCut: TopicCut | null;
  focusTopic: number | null;
  onFocusNode: (nodeId: number | null) => void;

  topK: number;
  onTopK: (k: number) => void;
  hasQuery: boolean;
  targetMode: 'centroid' | 'spatial' | 'raw';
  onTargetMode: (mode: 'centroid' | 'spatial' | 'raw') => void;

  pointScale: number;
  onPointScale: (scale: number) => void;
  showGrid: boolean;
  onShowGrid: (show: boolean) => void;
  autoRotate: boolean;
  onAutoRotate: (on: boolean) => void;
  rotateSpeed: number;
  onRotateSpeed: (speed: number) => void;
}

export const SpaceSettingsPanel: React.FC<SpaceSettingsPanelProps> = (props) => {
  const { tab, onTab } = props;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <nav className="flex shrink-0 gap-0.5 border-b border-line p-1.5" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.value}
            type="button"
            role="tab"
            aria-selected={tab === t.value}
            onClick={() => onTab(t.value)}
            className={cx(
              'relative flex flex-1 cursor-pointer flex-col items-center gap-1 rounded-md py-1.5 text-[10px] font-medium transition-colors',
              tab === t.value ? 'text-fg' : 'text-fg-4 hover:text-fg-2'
            )}
          >
            {tab === t.value && (
              <motion.span
                layoutId="settings-tab"
                className="absolute inset-0 rounded-md bg-white/[0.07]"
                transition={{ type: 'spring', stiffness: 420, damping: 34 }}
              />
            )}
            <span className="relative">{t.icon}</span>
            <span className="relative">{t.label}</span>
          </button>
        ))}
      </nav>

      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {tab === 'layout' && <LayoutTab {...props} />}
        {tab === 'cores' && <ColorsTab {...props} />}
        {tab === 'temas' && <TopicsTab {...props} />}
        {tab === 'busca' && <SearchTab {...props} />}
        {tab === 'cena' && <SceneTab {...props} />}
      </div>
    </div>
  );
};

/** Vizinhança e compactação ao vivo: o mapa mistura as combinações pré-calculadas enquanto o slider anda */
const TuningControls: React.FC<{ tuning: LayoutTuning; onTuning: (t: LayoutTuning) => void; grid: LayoutGrid | null }> = ({
  tuning,
  onTuning,
  grid
}) => {
  if (!grid) {
    return (
      <div className="mt-2 flex items-center gap-2 rounded-lg bg-white/[0.03] p-3 text-[11px] text-fg-4">
        <Spinner className="size-3" /> Preparando os ajustes…
      </div>
    );
  }
  const neighbors = Math.round(gridValue(grid.neighbors, tuning.n, true));
  const minDist = gridValue(grid.minDists, tuning.d);
  const done = grid.ready.length;
  return (
    <div className="mt-2 space-y-4 rounded-lg bg-white/[0.03] p-3">
      <RangeSetting
        label="Vizinhança"
        value={tuning.n}
        min={0}
        max={grid.neighbors.length - 1}
        step={0.01}
        onChange={(n) => onTuning({ ...tuning, n })}
        display={`~${neighbors} vizinhos`}
        hints={['detalhe', 'visão geral']}
      />
      <RangeSetting
        label="Compactação"
        value={tuning.d}
        min={0}
        max={grid.minDists.length - 1}
        step={0.01}
        onChange={(d) => onTuning({ ...tuning, d })}
        display={minDist.toFixed(2).replace('.', ',')}
        hints={['solto', 'apertado']}
      />
      {done < grid.total ? (
        <div>
          <div className="mb-1 flex items-center justify-between text-[10px] text-fg-4">
            <span className="flex items-center gap-1.5">
              {grid.computing && <Spinner className="size-3" />} Preparando combinações
            </span>
            <span className="font-mono tabular-nums">
              {done}/{grid.total}
            </span>
          </div>
          <div className="h-0.5 overflow-hidden rounded-full bg-white/[0.06]">
            <div className="h-full rounded-full bg-fg-3 transition-[width]" style={{ width: `${(done / grid.total) * 100}%` }} />
          </div>
          <p className="mt-1.5 text-[10px] leading-snug text-fg-4">
            Feito uma vez por canal. Enquanto isso, o slider usa as combinações que já estão prontas.
          </p>
        </div>
      ) : (
        <p className="text-[10px] leading-snug text-fg-4">Arraste: o mapa muda na hora.</p>
      )}
    </div>
  );
};

const LayoutTab: React.FC<SpaceSettingsPanelProps> = ({
  level,
  onLevel,
  layout,
  onLayout,
  loadingLayout,
  tuning,
  onTuning,
  layoutGrid
}) => (
  <div className="space-y-5">
    <Section title="Cada ponto é">
      <Segmented
        className="w-full"
        value={level}
        onChange={onLevel}
        options={[
          { value: 'trechos', label: 'Um trecho de fala' },
          { value: 'videos', label: 'Um vídeo inteiro' }
        ]}
      />
    </Section>

    <Section title="Organização do espaço">
      <div className="space-y-1.5">
        {LAYOUTS.map((option) => {
          const active = layout === option.value;
          return (
            <button
              key={option.value}
              type="button"
              onClick={() => onLayout(option.value)}
              className={cx(
                'w-full cursor-pointer rounded-lg p-2.5 text-left ring-1 transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                active ? 'bg-white/[0.06] ring-line-strong' : 'ring-transparent hover:bg-white/[0.03]'
              )}
            >
              <span className="flex items-center justify-between gap-2">
                <span className={cx('text-xs font-medium', active ? 'text-fg' : 'text-fg-2')}>{option.label}</span>
                {loadingLayout === option.value ? (
                  <span className="flex items-center gap-1.5 text-[10px] text-fg-4">
                    <Spinner className="size-3" /> calculando
                  </span>
                ) : (
                  active && <span className="size-1.5 rounded-full bg-accent" />
                )}
              </span>
              <span className="mt-0.5 block text-[11px] leading-snug text-fg-4">{option.description}</span>
              {option.slow && loadingLayout === option.value && option.value !== 'ajuste' && (
                <span className="mt-1 block text-[10px] text-fg-4">Na primeira vez leva até ~1 min; depois fica salvo.</span>
              )}
            </button>
          );
        })}
      </div>
      {layout === 'ajuste' && <TuningControls tuning={tuning} onTuning={onTuning} grid={layoutGrid} />}
    </Section>

  </div>
);

const ColorsTab: React.FC<SpaceSettingsPanelProps> = ({ colorMode, onColorMode, period, onPeriod, hasQuery }) => (
  <div className="space-y-5">
    {hasQuery && (
      <p className="rounded-lg bg-white/[0.04] px-3 py-2 text-[11px] leading-snug text-fg-3">
        Com uma busca ativa, os pontos mostram a nuvem da busca. Limpe a busca para ver estas cores.
      </p>
    )}
    <Section title="Colorir pontos por">
      <div className="space-y-1">
        {COLOR_MODES.map((mode) => {
          const active = colorMode === mode.value;
          return (
            <button
              key={mode.value}
              type="button"
              onClick={() => onColorMode(mode.value)}
              className={cx(
                'flex w-full cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
                active ? 'bg-white/[0.06]' : 'hover:bg-white/[0.03]'
              )}
            >
              <span className={cx('size-3.5 shrink-0 rounded-full ring-1', active ? 'bg-accent ring-accent/40' : 'ring-line-strong')} />
              <span className="min-w-0 flex-1">
                <span className={cx('block text-xs', active ? 'text-fg' : 'text-fg-2')}>{mode.label}</span>
                <span className="block text-[11px] text-fg-4">{mode.description}</span>
              </span>
            </button>
          );
        })}
      </div>
    </Section>

    <Section title="Período" hint="Os demais pontos ficam apagados">
      <Segmented
        className="w-full"
        value={period}
        onChange={onPeriod}
        options={[
          { value: 'todos', label: 'Tudo' },
          { value: '50', label: '50%', hint: 'Metade mais recente do canal' },
          { value: '25', label: '25%', hint: 'Quarto mais recente do canal' },
          { value: '10', label: '10%', hint: 'Vídeos mais recentes' }
        ]}
      />
    </Section>
  </div>
);

const TopicsTab: React.FC<SpaceSettingsPanelProps> = (props) => {
  const { fogOn, onFog, topicCut, focusTopic, onFocusNode, fogStyle } = props;

  const legend = (topicCut?.clusters ?? [])
    .map((cluster, index) => ({ cluster, index }))
    .filter(({ cluster }) => cluster.count > 0)
    .sort((a, b) => b.cluster.count - a.cluster.count);
  const total = Math.max(1, legend.reduce((sum, { cluster }) => sum + cluster.count, 0));

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-xs font-medium text-fg">Névoa de temas</h3>
          <p className="mt-0.5 text-[11px] text-fg-4">Áreas coloridas pelo assunto dos trechos</p>
        </div>
        <Switch checked={fogOn} onChange={onFog} label="Névoa de temas" />
      </div>

      <RangeSetting
        label="Granularidade"
        value={Math.min(props.topicCount, props.maxTopics)}
        min={2}
        max={props.maxTopics}
        onChange={props.onTopicCount}
        display={props.loadingTopics ? <Spinner className="size-3" /> : `${Math.min(props.topicCount, props.maxTopics)} temas`}
        hints={['Amplos', 'Específicos']}
      />

      {fogOn && (
        <>
          <RangeSetting
            label="Intensidade"
            value={fogStyle.intensity * 100}
            min={20}
            max={250}
            step={10}
            onChange={props.onFogIntensity}
            display={`${Math.round(fogStyle.intensity * 100)}%`}
          />
          <RangeSetting
            label="Espalhamento"
            value={fogStyle.spread}
            min={6}
            max={40}
            onChange={props.onFogSpread}
            display={fogStyle.spread <= 12 ? 'Concentrada' : fogStyle.spread >= 28 ? 'Difusa' : 'Média'}
          />
          <Section title="Rótulos">
            <Segmented
              className="w-full"
              value={fogStyle.labels}
              onChange={props.onFogLabels}
              options={[
                { value: 'none', label: 'Nenhum' },
                { value: 'main', label: 'Principais' },
                { value: 'all', label: 'Todos' }
              ]}
            />
          </Section>
        </>
      )}

      {topicCut && (
        <Section
          title="Temas · clique para isolar"
          action={
            focusTopic !== null && (
              <button type="button" onClick={() => onFocusNode(null)} className="cursor-pointer text-[11px] text-fg-3 hover:text-fg">
                Mostrar todos
              </button>
            )
          }
        >
          <ul className="-mx-1">
            {legend.map(({ cluster, index }) => {
              const active = focusTopic === index;
              return (
                <li key={cluster.node.id}>
                  <button
                    type="button"
                    onClick={() => onFocusNode(active ? null : cluster.node.id)}
                    className={cx(
                      'flex w-full cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1.5 text-left transition-colors',
                      active ? 'bg-white/[0.07]' : 'hover:bg-white/[0.04]',
                      focusTopic !== null && !active && 'opacity-50'
                    )}
                  >
                    <span className="size-2.5 shrink-0 rounded-full" style={{ background: rgb(cluster.color) }} />
                    <span className="min-w-0 flex-1 truncate text-xs text-fg-2">
                      {cluster.node.keywords.slice(0, 3).join(' · ') || 'sem palavras marcantes'}
                    </span>
                    <span className="font-mono text-[10px] text-fg-4 tabular-nums">
                      {((cluster.count / total) * 100).toFixed(cluster.count / total < 0.1 ? 1 : 0)}%
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
    </div>
  );
};

const SearchTab: React.FC<SpaceSettingsPanelProps> = ({ topK, onTopK, hasQuery, targetMode, onTargetMode }) => (
  <div className="space-y-5">
    <Section title="Resultados por busca">
      <Segmented
        className="w-full"
        value={topK}
        onChange={onTopK}
        options={[4, 6, 10, 16].map((k) => ({ value: k, label: String(k) }))}
      />
    </Section>
    <Section title="Ponto de referência da busca" hint={hasQuery ? undefined : 'Faça uma busca para ver o efeito'}>
      <Segmented
        className="w-full"
        value={targetMode}
        onChange={onTargetMode}
        options={[
          { value: 'centroid', label: 'Resultados', hint: 'Centro dos trechos encontrados' },
          { value: 'spatial', label: 'Vizinhos', hint: 'Pontos geometricamente mais próximos da busca' },
          { value: 'raw', label: 'Pergunta', hint: 'Posição direta da pergunta no mapa' }
        ]}
      />
    </Section>
  </div>
);

const SceneTab: React.FC<SpaceSettingsPanelProps> = (props) => (
  <div className="space-y-5">
    <RangeSetting
      label="Tamanho dos pontos"
      value={props.pointScale * 100}
      min={40}
      max={300}
      step={10}
      onChange={(v) => props.onPointScale(v / 100)}
      display={`${Math.round(props.pointScale * 100)}%`}
    />
    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-fg-2">
      Grade no chão
      <Switch checked={props.showGrid} onChange={props.onShowGrid} label="Grade no chão" />
    </label>
    <label className="flex cursor-pointer items-center justify-between gap-3 text-xs text-fg-2">
      Girar sozinho
      <Switch checked={props.autoRotate} onChange={props.onAutoRotate} label="Girar sozinho" />
    </label>
    {props.autoRotate && (
      <RangeSetting
        label="Velocidade do giro"
        value={props.rotateSpeed * 10}
        min={2}
        max={40}
        onChange={(v) => props.onRotateSpeed(v / 10)}
        display={`${props.rotateSpeed.toFixed(1)}×`}
      />
    )}
  </div>
);

const Section: React.FC<{ title: string; hint?: string; action?: React.ReactNode; children: React.ReactNode }> = ({
  title,
  hint,
  action,
  children
}) => (
  <section>
    <div className="mb-2 flex items-baseline justify-between gap-2">
      <h3 className="text-[11px] text-fg-4">{title}</h3>
      {action}
    </div>
    {children}
    {hint && <p className="mt-1.5 text-[10px] text-fg-4">{hint}</p>}
  </section>
);

export const Switch: React.FC<{ checked: boolean; onChange: (checked: boolean) => void; label: string }> = ({
  checked,
  onChange,
  label
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={cx('relative h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors', checked ? 'bg-fg' : 'bg-white/[0.1]')}
  >
    <span
      className={cx(
        'absolute top-0.5 left-0.5 size-4 rounded-full transition-transform',
        checked ? 'translate-x-4 bg-canvas' : 'bg-fg-3'
      )}
    />
  </button>
);

const RangeSetting: React.FC<{
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  display: React.ReactNode;
  hints?: [string, string];
}> = ({ label, value, min, max, step = 1, onChange, display, hints }) => (
  <div>
    <div className="mb-1.5 flex items-center justify-between text-[11px]">
      <span className="text-fg-4">{label}</span>
      <span className="font-mono text-fg-3 tabular-nums">{display}</span>
    </div>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      aria-label={label}
      className="h-1 w-full cursor-pointer accent-fg"
    />
    {hints && (
      <p className="mt-1 flex justify-between text-[10px] text-fg-4">
        <span>{hints[0]}</span>
        <span>{hints[1]}</span>
      </p>
    )}
  </div>
);
