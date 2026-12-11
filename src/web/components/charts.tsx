import React, { useLayoutEffect, useRef, useState } from 'react';
import { Table2, ChartNoAxesColumn } from 'lucide-react';
import { IconButton, cx } from './ui.js';

/**
 * Gráficos em SVG da aba Estatísticas.
 * Paleta categórica validada contra a superfície escura do app (ordem fixa, nunca reciclada);
 * marcas finas, grade recessiva, tooltip no hover e tabela equivalente em cada gráfico.
 */
export const SERIES = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#008300', '#9085e9'];
export const OTHER = '#52525b';
const GRID = '#27272a';
const AXIS = '#3f3f46';

const nf = new Intl.NumberFormat('pt-BR');
const compact = new Intl.NumberFormat('pt-BR', { notation: 'compact', maximumFractionDigits: 1 });
export const formatNumber = (n: number) => (Math.abs(n) >= 10000 ? compact.format(n) : nf.format(n));

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
/** "2024" → "2024"; "2024-03" → "mar 2024"; "2024-T2" → "2º tri 2024" */
export function formatPeriod(period: string, short = false) {
  const [y, m] = period.split('-');
  if (!m) return y;
  if (m.startsWith('T')) return short ? `T${m.slice(1)} ${y.slice(2)}` : `${m.slice(1)}º tri ${y}`;
  return short ? `${MONTHS[Number(m) - 1]} ${y.slice(2)}` : `${MONTHS[Number(m) - 1]} ${y}`;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Passos "redondos" para o eixo Y (0, 50, 100…) */
function niceTicks(max: number, count = 3): number[] {
  if (max <= 0) return [0];
  const raw = max / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((f) => f * magnitude).find((s) => s >= raw) ?? raw;
  const ticks = [];
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(Math.round(v * 1000) / 1000);
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

/** Rótulos do eixo X sem encavalar: mostra um a cada N períodos */
function labelEvery(count: number, width: number, labelWidth: number) {
  return Math.max(1, Math.ceil((count * labelWidth) / Math.max(1, width)));
}

/**
 * Tooltip ao lado do cursor: à direita quando cabe, senão vira para a esquerda — nunca fica por cima do ponteiro.
 * A largura é medida depois de renderizar, então funciona para qualquer conteúdo.
 */
const Tooltip: React.FC<{ x: number; y: number; containerWidth: number; children: React.ReactNode }> = ({
  x,
  y,
  containerWidth,
  children
}) => {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(170);
  useLayoutEffect(() => {
    if (ref.current) setWidth(ref.current.offsetWidth);
  });
  const gap = 14;
  const left = x + gap + width <= containerWidth ? x + gap : Math.max(0, x - gap - width);
  return (
    <div
      ref={ref}
      className="pointer-events-none absolute z-10 max-w-64 min-w-32 rounded-lg bg-raised/95 px-3 py-2 text-xs shadow-xl ring-1 ring-line-strong backdrop-blur"
      style={{ left, top: Math.max(0, y - 10) }}
    >
      {children}
    </div>
  );
};

export interface Series {
  label: string;
  color: string;
  values: number[];
}

interface TimeChartProps {
  periods: string[];
  series: Series[];
  height?: number;
  /** Período destacado (selecionado por clique) */
  selected?: string | null;
  onSelect?: (period: string | null) => void;
  valueLabel: string;
  formatValue?: (n: number) => string;
}

const PAD = { top: 12, right: 8, bottom: 26, left: 40 };

/**
 * Tempo no eixo X. Uma série → colunas (clicáveis); duas ou mais → linhas com mira vertical.
 * Um eixo só; a tooltip lista todas as séries do período sob o cursor.
 */
export const TimeChart: React.FC<TimeChartProps> = ({
  periods,
  series,
  height = 200,
  selected,
  onSelect,
  valueLabel,
  formatValue = formatNumber
}) => {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = height - PAD.top - PAD.bottom;
  const max = Math.max(1, ...series.flatMap((s) => s.values));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const band = periods.length ? plotW / periods.length : 0;
  const xAt = (i: number) => PAD.left + band * i + band / 2;
  const yAt = (v: number) => PAD.top + plotH - (v / top) * plotH;
  const every = labelEvery(periods.length, plotW, periods[0]?.includes('-') ? 52 : 36);
  const columns = series.length === 1;
  const barW = Math.min(24, Math.max(1, band - 2));

  const indexFromEvent = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor((e.clientX - rect.left - PAD.left) / Math.max(1, band));
    return i >= 0 && i < periods.length ? i : null;
  };

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      {width > 0 && (
        <svg
          width={width}
          height={height}
          className={cx('block', onSelect && 'cursor-pointer')}
          onPointerMove={(e) => setHover(indexFromEvent(e))}
          onPointerLeave={() => setHover(null)}
          onClick={(e) => {
            const i = indexFromEvent(e);
            if (i === null || !onSelect) return;
            onSelect(periods[i] === selected ? null : periods[i]);
          }}
          role="img"
          aria-label={`${valueLabel} por período`}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={yAt(t)} y2={yAt(t)} stroke={t === 0 ? AXIS : GRID} strokeWidth={1} />
              <text x={PAD.left - 8} y={yAt(t)} dy="0.32em" textAnchor="end" className="fill-fg-4 font-mono text-[10px] tabular-nums">
                {formatNumber(t)}
              </text>
            </g>
          ))}
          {periods.map((p, i) =>
            i % every === 0 ? (
              <text key={p} x={xAt(i)} y={height - 8} textAnchor="middle" className="fill-fg-4 font-mono text-[10px]">
                {formatPeriod(p, true)}
              </text>
            ) : null
          )}

          {/* Destaque do período selecionado / sob o cursor */}
          {periods.map((p, i) =>
            p === selected || i === hover ? (
              <rect
                key={`band-${p}`}
                x={PAD.left + band * i}
                y={PAD.top}
                width={band}
                height={plotH}
                fill="#fafafa"
                opacity={p === selected ? 0.07 : 0.04}
              />
            ) : null
          )}

          {columns
            ? series[0].values.map((v, i) => {
                const h = (v / top) * plotH;
                if (h <= 0) return null;
                const x = xAt(i) - barW / 2;
                const y = PAD.top + plotH - h;
                const r = Math.min(4, barW / 2, h);
                // Topo arredondado (4px), base reta sobre a linha de base
                return (
                  <path
                    key={periods[i]}
                    d={`M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${y + h} Z`}
                    fill={series[0].color}
                    opacity={selected && periods[i] !== selected ? 0.45 : 1}
                  />
                );
              })
            : series.map((s) => (
                <polyline
                  key={s.label}
                  points={s.values.map((v, i) => `${xAt(i)},${yAt(v)}`).join(' ')}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}

          {!columns && hover !== null && (
            <>
              <line x1={xAt(hover)} x2={xAt(hover)} y1={PAD.top} y2={PAD.top + plotH} stroke="#71717a" strokeWidth={1} />
              {series.map((s) => (
                <circle key={s.label} cx={xAt(hover)} cy={yAt(s.values[hover])} r={4} fill={s.color} stroke="#111113" strokeWidth={2} />
              ))}
            </>
          )}
        </svg>
      )}

      {hover !== null && width > 0 && (
        <Tooltip x={xAt(hover)} y={PAD.top} containerWidth={width}>
          <p className="mb-1 text-fg-3">{formatPeriod(periods[hover])}</p>
          {series.map((s) => (
            <p key={s.label} className="flex items-center gap-2">
              {series.length > 1 && <span className="h-0.5 w-3 rounded-full" style={{ background: s.color }} />}
              <span className="font-medium text-fg tabular-nums">{formatValue(s.values[hover])}</span>
              <span className="truncate text-fg-3">{series.length > 1 ? s.label : valueLabel}</span>
            </p>
          ))}
        </Tooltip>
      )}
    </div>
  );
};

export interface StackRow {
  period: string;
  shares: number[];
  other: number;
}

/**
 * Parcela de cada série ao longo do tempo (área empilhada 100%).
 * Lavagem da cor a ~35% com contorno de 2px na cor da série; mira + tooltip com todas as parcelas.
 */
export const ShareChart: React.FC<{ rows: StackRow[]; labels: string[]; height?: number }> = ({ rows, labels, height = 220 }) => {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = height - PAD.top - PAD.bottom;
  const n = rows.length;
  const xAt = (i: number) => PAD.left + (n <= 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const yAt = (v: number) => PAD.top + plotH - v * plotH;
  const every = labelEvery(n, plotW, rows[0]?.period.includes('-') ? 52 : 36);

  // Camadas de baixo para cima: série 1 na base, "Outros" no topo
  const layers = [...labels.map((_, s) => rows.map((r) => r.shares[s] ?? 0)), rows.map((r) => r.other)];
  const cumulative: number[][] = [];
  layers.forEach((layer, li) => cumulative.push(layer.map((v, i) => v + (li ? cumulative[li - 1][i] : 0))));
  const colors = [...labels.map((_, i) => SERIES[i]), OTHER];

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      {width > 0 && n > 0 && (
        <svg
          width={width}
          height={height}
          className="block"
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const rel = (e.clientX - rect.left - PAD.left) / Math.max(1, plotW);
            setHover(Math.max(0, Math.min(n - 1, Math.round(rel * (n - 1)))));
          }}
          onPointerLeave={() => setHover(null)}
          role="img"
          aria-label="Parcela de cada tema por período"
        >
          {[0, 0.5, 1].map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={width - PAD.right} y1={yAt(t)} y2={yAt(t)} stroke={t === 0 ? AXIS : GRID} strokeWidth={1} />
              <text x={PAD.left - 8} y={yAt(t)} dy="0.32em" textAnchor="end" className="fill-fg-4 font-mono text-[10px]">
                {t * 100}%
              </text>
            </g>
          ))}
          {rows.map((r, i) =>
            i % every === 0 ? (
              // Nas pontas o rótulo encosta para dentro, senão sai cortado pela borda
              <text
                key={r.period}
                x={xAt(i)}
                y={height - 8}
                textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}
                className="fill-fg-4 font-mono text-[10px]"
              >
                {formatPeriod(r.period, true)}
              </text>
            ) : null
          )}
          {cumulative.map((upper, li) => {
            const lower = li ? cumulative[li - 1] : upper.map(() => 0);
            const d =
              upper.map((v, i) => `${i ? 'L' : 'M'}${xAt(i)},${yAt(v)}`).join(' ') +
              ' ' +
              lower
                .map((v, i) => [i, v] as const)
                .reverse()
                .map(([i, v]) => `L${xAt(i)},${yAt(v)}`)
                .join(' ') +
              ' Z';
            return (
              <g key={li}>
                <path d={d} fill={colors[li]} opacity={0.35} />
                <polyline
                  points={upper.map((v, i) => `${xAt(i)},${yAt(v)}`).join(' ')}
                  fill="none"
                  stroke={colors[li]}
                  strokeWidth={li === cumulative.length - 1 ? 0 : 2}
                  strokeLinejoin="round"
                />
              </g>
            );
          })}
          {hover !== null && <line x1={xAt(hover)} x2={xAt(hover)} y1={PAD.top} y2={PAD.top + plotH} stroke="#a1a1aa" strokeWidth={1} />}
        </svg>
      )}
      {hover !== null && width > 0 && rows[hover] && (
        <Tooltip x={xAt(hover)} y={PAD.top} containerWidth={width}>
          <p className="mb-1 text-fg-3">{formatPeriod(rows[hover].period)}</p>
          {[...labels.map((label, s) => ({ label, v: rows[hover].shares[s] ?? 0, c: SERIES[s] })), { label: 'Outros', v: rows[hover].other, c: OTHER }]
            .reverse()
            .map(({ label, v, c }) => (
              <p key={label} className="flex items-center gap-2">
                <span className="h-0.5 w-3 shrink-0 rounded-full" style={{ background: c }} />
                <span className="w-9 font-medium text-fg tabular-nums">{Math.round(v * 100)}%</span>
                <span className="truncate text-fg-3">{label}</span>
              </p>
            ))}
        </Tooltip>
      )}
    </div>
  );
};

/** Legenda: chave (linha ou retângulo, como a marca) + texto em tinta neutra */
export const Legend: React.FC<{ items: Array<{ label: string; color: string }>; shape?: 'line' | 'rect' }> = ({
  items,
  shape = 'line'
}) => (
  <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-fg-3">
    {items.map((item) => (
      <span key={item.label} className="flex items-center gap-1.5">
        <span
          className={shape === 'line' ? 'h-0.5 w-3.5 rounded-full' : 'size-2.5 rounded-sm'}
          style={{ background: item.color }}
        />
        {item.label}
      </span>
    ))}
  </div>
);

/** Onde, dentro dos vídeos, o termo aparece (faixas iguais do início ao fim; ocupa a largura toda) */
export const PositionStrip: React.FC<{ bins: number[]; color: string }> = ({ bins, color }) => {
  const max = Math.max(1, ...bins);
  const total = bins.reduce((a, b) => a + b, 0) || 1;
  const step = 100 / bins.length;
  return (
    <div>
      <div className="flex h-16 items-end gap-0.5 border-b border-line">
        {bins.map((v, i) => (
          <div key={i} className="group relative flex h-full flex-1 items-end justify-center">
            <div
              className="w-full max-w-6 rounded-t-[4px]"
              style={{ height: `${Math.max(v ? 4 : 0, (v / max) * 100)}%`, background: color }}
            />
            <span className="pointer-events-none absolute -top-7 left-1/2 z-10 hidden -translate-x-1/2 rounded bg-raised px-1.5 py-0.5 text-[10px] whitespace-nowrap text-fg ring-1 ring-line-strong group-hover:block">
              <span className="font-medium">{Math.round((v / total) * 100)}%</span> · entre {Math.round(i * step)}% e{' '}
              {Math.round((i + 1) * step)}% do vídeo
            </span>
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-fg-4">
        <span>início do vídeo</span>
        <span>meio</span>
        <span>fim</span>
      </div>
    </div>
  );
};

/** Card de gráfico com alternância para a tabela equivalente (acessível sem hover) */
export const ChartCard: React.FC<{
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  table?: { head: string[]; rows: Array<Array<string | number>> };
  children: React.ReactNode;
  className?: string;
}> = ({ title, subtitle, actions, table, children, className }) => {
  const [showTable, setShowTable] = useState(false);
  return (
    <section className={cx('rounded-xl bg-surface p-4 ring-1 ring-line', className)}>
      <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium text-fg">{title}</h3>
          {subtitle && <p className="mt-0.5 text-xs text-fg-4">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-2">
          {actions}
          {table && (
            <IconButton
              onClick={() => setShowTable(!showTable)}
              title={showTable ? 'Ver como gráfico' : 'Ver como tabela'}
              aria-label={showTable ? 'Ver como gráfico' : 'Ver como tabela'}
            >
              {showTable ? <ChartNoAxesColumn size={15} /> : <Table2 size={15} />}
            </IconButton>
          )}
        </div>
      </header>
      {showTable && table ? (
        <div className="max-h-72 overflow-auto">
          <table className="w-full text-left text-xs">
            <thead className="sticky top-0 bg-surface text-fg-4">
              <tr>
                {table.head.map((h) => (
                  <th key={h} className="py-1.5 pr-4 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="text-fg-2">
              {table.rows.map((row, i) => (
                <tr key={i} className="border-t border-line">
                  {row.map((cell, j) => (
                    <td key={j} className={cx('py-1.5 pr-4', typeof cell === 'number' && 'font-mono tabular-nums')}>
                      {typeof cell === 'number' ? formatNumber(cell) : cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        children
      )}
    </section>
  );
};

export interface BurstSeries {
  label: string;
  values: number[];
  peak: string | null;
}

const pct = (v: number) => `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%`;

/**
 * Rótulos de ano no eixo X de séries trimestrais/mensais: só onde o ano muda.
 * Um ano que ocupa só o fim do eixo inicial (ex.: 2 meses de 2019) é pulado para não encavalar no seguinte.
 */
function yearTicks(periods: string[]) {
  const perYear = periods.length > 30 ? 12 : 4;
  const ticks = periods
    .map((p, i) => ({ i, year: p.slice(0, 4), first: i === 0 || periods[i - 1].slice(0, 4) !== p.slice(0, 4) }))
    .filter((t) => t.first);
  return ticks.filter((t, k) => k + 1 >= ticks.length || ticks[k + 1].i - t.i >= Math.ceil(perYear / 2));
}

/**
 * Curvas sobrepostas: cada assunto é uma área suave no mesmo eixo, com o nome no pico.
 * Uma cor só (identidade pelo rótulo direto, não por cor); o assunto sob o cursor acende no destaque.
 */
export const BurstOverlay: React.FC<{ periods: string[]; series: BurstSeries[]; onPick?: (label: string) => void; height?: number }> = ({
  periods,
  series,
  onPick,
  height = 320
}) => {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<{ s: number; i: number } | null>(null);
  const pad = { top: 28, right: 12, bottom: 26, left: 40 };
  const plotW = Math.max(0, width - pad.left - pad.right);
  const plotH = height - pad.top - pad.bottom;
  const n = periods.length;
  const max = Math.max(0.01, ...series.flatMap((s) => s.values));
  const ticks = niceTicks(max * 100, 3).map((t) => t / 100);
  const top = ticks[ticks.length - 1] || max;
  const xAt = (i: number) => pad.left + (n <= 1 ? plotW / 2 : (plotW * i) / (n - 1));
  const yAt = (v: number) => pad.top + plotH - (v / top) * plotH;

  // Curva suave (Catmull-Rom → Bézier) sem passar abaixo de zero
  const curve = (values: number[]) => {
    const pts = values.map((v, i) => [xAt(i), yAt(v)] as const);
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(pts.length - 1, i + 2)];
      const c1y = Math.min(yAt(0), p1[1] + (p2[1] - p0[1]) / 6);
      const c2y = Math.min(yAt(0), p2[1] - (p3[1] - p1[1]) / 6);
      d += ` C${p1[0] + (p2[0] - p0[0]) / 6},${c1y} ${p2[0] - (p3[0] - p1[0]) / 6},${c2y} ${p2[0]},${p2[1]}`;
    }
    return d;
  };

  // Rótulos no pico, do assunto mais forte para o mais fraco; o que não cabe some (aparece no hover)
  const labels: Array<{ s: number; x: number; y: number; w: number }> = [];
  if (width > 0) {
    const order = series.map((s, idx) => ({ idx, peakV: Math.max(...s.values) })).sort((a, b) => b.peakV - a.peakV);
    for (const { idx } of order) {
      const s = series[idx];
      const pi = s.peak && periods.includes(s.peak) ? periods.indexOf(s.peak) : s.values.indexOf(Math.max(...s.values));
      const w = Math.min(160, s.label.length * 5.6 + 8);
      const x = Math.min(width - pad.right - w / 2, Math.max(pad.left + w / 2, xAt(pi)));
      for (const dy of [-8, -22, -36]) {
        const y = yAt(s.values[pi]) + dy;
        if (y < 10) continue;
        const free = labels.every((l) => Math.abs(l.x - x) > (l.w + w) / 2 + 4 || Math.abs(l.y - y) > 13);
        if (free) {
          labels.push({ s: idx, x, y, w });
          break;
        }
      }
    }
  }

  return (
    <div ref={ref} className="relative w-full" style={{ height }}>
      {width > 0 && n > 1 && (
        <svg
          width={width}
          height={height}
          className={cx('block', onPick && 'cursor-pointer')}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const i = Math.max(0, Math.min(n - 1, Math.round(((e.clientX - rect.left - pad.left) / Math.max(1, plotW)) * (n - 1))));
            const y = e.clientY - rect.top;
            // O assunto mais próximo do cursor na vertical, naquele período
            let best = -1, bestDist = Infinity;
            series.forEach((s, si) => {
              const dist = Math.abs(yAt(s.values[i]) - y);
              if (s.values[i] > 0.002 && dist < bestDist) [best, bestDist] = [si, dist];
            });
            setHover(best >= 0 && bestDist < 40 ? { s: best, i } : null);
          }}
          onPointerLeave={() => setHover(null)}
          onClick={() => hover && onPick?.(series[hover.s].label)}
          role="img"
          aria-label="Parcela de cada assunto ao longo do tempo"
        >
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.left} x2={width - pad.right} y1={yAt(t)} y2={yAt(t)} stroke={t === 0 ? AXIS : GRID} strokeWidth={1} />
              <text x={pad.left - 8} y={yAt(t)} dy="0.32em" textAnchor="end" className="fill-fg-4 font-mono text-[10px]">
                {pct(t)}
              </text>
            </g>
          ))}
          {yearTicks(periods).map(({ i, year }) => (
            <text key={year} x={xAt(i)} y={height - 8} textAnchor={i === 0 ? 'start' : 'middle'} className="fill-fg-4 font-mono text-[10px]">
              {year}
            </text>
          ))}
          {series.map((s, si) => {
            const active = hover?.s === si;
            const dim = hover && !active;
            const d = curve(s.values);
            return (
              <g key={s.label} opacity={dim ? 0.3 : 1}>
                <path d={`${d} L${xAt(n - 1)},${yAt(0)} L${xAt(0)},${yAt(0)} Z`} fill={active ? '#ff4d4f' : SERIES[0]} opacity={active ? 0.22 : 0.09} />
                <path d={d} fill="none" stroke={active ? '#ff4d4f' : '#71717a'} strokeWidth={active ? 2 : 1.25} strokeLinejoin="round" />
              </g>
            );
          })}
          {labels.map((l) => (
            <text
              key={series[l.s].label}
              x={l.x}
              y={l.y}
              textAnchor="middle"
              className={cx('text-[10px]', hover?.s === l.s ? 'fill-fg' : 'fill-fg-3')}
              style={{ paintOrder: 'stroke', stroke: '#111113', strokeWidth: 3 }}
            >
              {series[l.s].label}
            </text>
          ))}
          {hover && (
            <circle cx={xAt(hover.i)} cy={yAt(series[hover.s].values[hover.i])} r={4} fill="#ff4d4f" stroke="#111113" strokeWidth={2} />
          )}
        </svg>
      )}
      {hover && width > 0 && (
        <Tooltip x={xAt(hover.i)} y={yAt(series[hover.s].values[hover.i]) - 10} containerWidth={width}>
          <p className="font-medium text-fg">{pct(series[hover.s].values[hover.i])} dos trechos</p>
          <p className="text-fg-2">{series[hover.s].label}</p>
          <p className="mt-0.5 text-fg-4">
            {formatPeriod(periods[hover.i])}
            {series[hover.s].peak && ` · pico ${formatPeriod(series[hover.s].peak!)}`}
          </p>
        </Tooltip>
      )}
    </div>
  );
};

const ROW_LABEL = 'grid grid-cols-[minmax(8rem,13rem)_1fr] items-center gap-3';

/**
 * Linha do tempo: cada assunto é uma barra do período em que esteve ativo (≥ 35% do seu pico), com um ponto no pico.
 * Lê como um "quem apareceu quando" do canal.
 */
export const BurstTimeline: React.FC<{ periods: string[]; series: BurstSeries[]; onPick?: (label: string) => void }> = ({
  periods,
  series,
  onPick
}) => {
  const n = periods.length;
  const pos = (i: number) => `${(i / Math.max(1, n - 1)) * 100}%`;
  return (
    <div>
      <div className="relative">
        {/* Grade de anos atrás das barras */}
        <div className={cx(ROW_LABEL, 'pointer-events-none absolute inset-0')}>
          <span />
          <span className="relative h-full">
            {yearTicks(periods).map(({ i, year }) => (
              <span key={year} className="absolute inset-y-0 w-px bg-line" style={{ left: pos(i) }} />
            ))}
          </span>
        </div>
        <div className="relative space-y-1">
          {series.map((s) => {
            // Pico informado pelo servidor (só trimestres com volume); o máximo da curva pode cair num estimado
            const peakI = s.peak && periods.includes(s.peak) ? periods.indexOf(s.peak) : s.values.indexOf(Math.max(...s.values));
            const peakV = s.values[peakI];
            let from = peakI, to = peakI;
            while (from > 0 && s.values[from - 1] >= peakV * 0.35) from--;
            while (to < n - 1 && s.values[to + 1] >= peakV * 0.35) to++;
            return (
              <button
                key={s.label}
                type="button"
                onClick={() => onPick?.(s.label)}
                title={`${s.label}: de ${formatPeriod(periods[from])} a ${formatPeriod(periods[to])}, pico em ${formatPeriod(periods[peakI])} (${pct(peakV)} dos trechos)`}
                className={cx(ROW_LABEL, 'group w-full rounded-md px-1.5 py-1 text-left transition-colors', onPick && 'cursor-pointer hover:bg-white/[0.03]')}
              >
                <span className="truncate text-xs text-fg-2 group-hover:text-fg">{s.label}</span>
                <span className="relative h-4">
                  <span
                    className="absolute top-1/2 h-1.5 -translate-y-1/2 rounded-full"
                    style={{ left: pos(from), width: `max(6px, calc(${pos(to)} - ${pos(from)}))`, background: SERIES[0], opacity: 0.55 }}
                  />
                  <span
                    className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface"
                    style={{ left: pos(peakI), background: SERIES[0] }}
                  />
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className={cx(ROW_LABEL, 'mt-1 px-1.5')}>
        <span />
        <span className="relative h-4 font-mono text-[10px] text-fg-4">
          {yearTicks(periods).map(({ i, year }) => (
            <span key={year} className="absolute -translate-x-1/2" style={{ left: pos(i) }}>
              {year}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
};

/**
 * Mapa de calor: linhas = assuntos, colunas = períodos, cor (um tom só) = parcela.
 * `normalize: 'row'` compara a forma de cada assunto (quando foi forte); 'all' compara tamanhos entre assuntos.
 */
export const Heatmap: React.FC<{
  periods: string[];
  series: BurstSeries[];
  normalize?: 'row' | 'all';
  onPick?: (label: string) => void;
}> = ({ periods, series, normalize = 'row', onPick }) => {
  const globalMax = Math.max(1e-9, ...series.flatMap((s) => s.values));
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[36rem] space-y-0.5">
        {series.map((s) => {
          const max = normalize === 'row' ? Math.max(1e-9, ...s.values) : globalMax;
          return (
            <div key={s.label} className={ROW_LABEL}>
              <button
                type="button"
                onClick={() => onPick?.(s.label)}
                className={cx('truncate px-1.5 text-left text-xs text-fg-2', onPick && 'cursor-pointer hover:text-fg')}
              >
                {s.label}
              </button>
              <span className="flex h-5 gap-0.5">
                {s.values.map((v, i) => (
                  <span
                    key={periods[i]}
                    title={`${s.label} · ${formatPeriod(periods[i])}: ${pct(v)} dos trechos`}
                    className="flex-1 rounded-[2px]"
                    style={{ background: SERIES[0], opacity: v > 0 ? 0.08 + 0.92 * (v / max) : 0.03 }}
                  />
                ))}
              </span>
            </div>
          );
        })}
        <div className={cx(ROW_LABEL, 'pt-1')}>
          <span />
          <span className="relative h-4 font-mono text-[10px] text-fg-4">
            {yearTicks(periods).map(({ i, year }) => (
              <span key={year} className="absolute" style={{ left: `${(i / periods.length) * 100}%` }}>
                {year}
              </span>
            ))}
          </span>
        </div>
      </div>
    </div>
  );
};
