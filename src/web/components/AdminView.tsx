import React, { useEffect, useMemo, useState } from 'react';
import { Activity, Cpu, ExternalLink, Gauge, Library, ListOrdered, type LucideIcon } from 'lucide-react';
import type { IngestState, QueueSnapshot, SystemTelemetry } from '../types.js';
import { useUrlState } from '../url-state.js';
import { ChannelSwitcher } from './ChannelSwitcher.js';
import { IngestQueuePanel } from './IngestQueuePanel.js';
import { IngestStudioView } from './IngestStudioView.js';
import { SERIES } from './charts.js';
import { Segmented, Spinner, cx } from './ui.js';

const SECTIONS = ['geral', 'execucoes', 'canais', 'fila', 'sistema'] as const;
type Section = (typeof SECTIONS)[number];

const NAV: Array<{ id: Section; label: string; icon: LucideIcon }> = [
  { id: 'geral', label: 'Visão geral', icon: Gauge },
  { id: 'execucoes', label: 'Execuções', icon: Activity },
  { id: 'canais', label: 'Canais', icon: Library },
  { id: 'fila', label: 'Fila', icon: ListOrdered },
  { id: 'sistema', label: 'Sistema', icon: Cpu }
];

interface CallUsage {
  model: string;
  input: number;
  output: number;
  thinking: number;
  cached: number;
  costIn: number | null;
  costOut: number | null;
  cost: number | null;
}

interface Run {
  id: string;
  at: string;
  kind: 'question' | 'background';
  mode?: 'normal' | 'profundo';
  channel?: string;
  question?: string;
  who?: string;
  admin?: boolean;
  latencyMs: number;
  cached?: boolean;
  error?: string;
  tools?: number;
  snapshot?: string;
  calls: CallUsage[];
  costIn: number | null;
  costOut: number | null;
  cost: number | null;
}

interface RunsResponse {
  runs: Run[];
  unpricedModels: string[];
  budget: { used: number; limit: number };
}

const usd = (v: number | null | undefined) => {
  if (v === null || v === undefined) return '—';
  const digits = v !== 0 && Math.abs(v) < 0.1 ? 4 : 2;
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v);
};
const int = (v: number) => v.toLocaleString('pt-BR');
const localDay = (iso: string) => new Date(iso).toLocaleDateString('sv-SE');
const sumCost = (runs: Run[], key: 'cost' | 'costIn' | 'costOut' = 'cost') =>
  runs.reduce<number | null>((sum, r) => (sum === null || r[key] === null ? null : sum + (r[key] ?? 0)), 0);
const cachedShare = (calls: CallUsage[]) => {
  const input = calls.reduce((sum, c) => sum + c.input, 0);
  return input ? `${Math.round((calls.reduce((sum, c) => sum + c.cached, 0) / input) * 100)}%` : '—';
};
/** A resposta completa, como a pessoa viu, aberta no Consultar */
const answerUrl = (r: Run) =>
  r.snapshot && r.channel && r.question
    ? `/?${new URLSearchParams({ canal: r.channel, q: r.question, id: r.snapshot })}`
    : null;
const tokens = (r: Run) => r.calls.reduce((sum, c) => sum + c.input + c.output + c.thinking, 0);

function useRuns(days: number) {
  const [data, setData] = useState<RunsResponse | null>(null);
  useEffect(() => {
    let stopped = false;
    const load = () =>
      fetch(`/api/admin/runs?days=${days}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((d) => !stopped && d && setData(d))
        .catch(() => {});
    load();
    const timer = setInterval(load, 30_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [days]);
  return data;
}

const Stat: React.FC<{ label: string; value: string; sub?: string }> = ({ label, value, sub }) => (
  <div className="rounded-xl bg-surface px-4 py-3.5 ring-1 ring-line">
    <p className="text-xs text-fg-4">{label}</p>
    <p className="mt-1 font-mono text-xl text-fg tabular-nums">{value}</p>
    {sub && <p className="mt-0.5 truncate text-xs text-fg-4">{sub}</p>}
  </div>
);

/** Custo por dia: uma série, barras finas; o valor aparece ao passar o mouse */
const DailyCost: React.FC<{ runs: Run[] }> = ({ runs }) => {
  const [hover, setHover] = useState<number | null>(null);
  const days = useMemo(() => {
    const list = Array.from({ length: 7 }, (_, i) => localDay(new Date(Date.now() - (6 - i) * 86400_000).toISOString()));
    return list.map((day) => {
      const own = runs.filter((r) => localDay(r.at) === day);
      return { day, cost: sumCost(own) ?? 0, count: own.filter((r) => r.kind === 'question').length };
    });
  }, [runs]);
  const max = Math.max(...days.map((d) => d.cost), 0.0001);
  const label = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: 'numeric' });

  return (
    <figure className="rounded-xl bg-surface p-4 ring-1 ring-line">
      <figcaption className="flex items-baseline justify-between text-xs">
        <span className="text-fg-2">Custo por dia</span>
        <span className="text-fg-4">últimos 7 dias</span>
      </figcaption>
      <div className="relative mt-4 flex h-36 items-end gap-3 border-b border-line">
        {days.map((d, i) => (
          <div
            key={d.day}
            className="relative flex h-full flex-1 cursor-default items-end justify-center"
            onMouseEnter={() => setHover(i)}
            onMouseLeave={() => setHover(null)}
          >
            <div
              className="w-full max-w-9 rounded-t transition-opacity"
              style={{ height: `${Math.max(d.cost > 0 ? 2 : 0, (d.cost / max) * 100)}%`, background: SERIES[0], opacity: hover === null || hover === i ? 1 : 0.45 }}
            />
            {hover === i && (
              <div className="pointer-events-none absolute bottom-full z-10 mb-1 rounded-lg bg-raised px-2.5 py-1.5 text-xs whitespace-nowrap shadow-xl ring-1 ring-line-strong">
                <p className="text-fg-3">{label(d.day)}</p>
                <p className="font-mono text-fg tabular-nums">{usd(d.cost)}</p>
                <p className="text-fg-4">{int(d.count)} perguntas</p>
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex gap-3">
        {days.map((d) => (
          <span key={d.day} className="flex-1 text-center text-[10px] text-fg-4">
            {label(d.day)}
          </span>
        ))}
      </div>
    </figure>
  );
};

const Overview: React.FC = () => {
  const data = useRuns(7);
  if (!data) return <Loading />;
  const today = localDay(new Date().toISOString());
  const todayRuns = data.runs.filter((r) => localDay(r.at) === today);
  const questions = todayRuns.filter((r) => r.kind === 'question');
  const deep = questions.filter((r) => r.mode === 'profundo');
  const errors = questions.filter((r) => r.error && r.error !== 'cancelado pelo usuário');
  const cached = questions.filter((r) => r.cached);
  const people = new Set(questions.map((r) => r.who)).size;
  const weekCost = sumCost(data.runs);
  const byChannel = new Map<string, { cost: number; count: number }>();
  for (const r of data.runs) {
    if (!r.channel) continue;
    const row = byChannel.get(r.channel) ?? { cost: 0, count: 0 };
    row.cost += r.cost ?? 0;
    row.count += 1;
    byChannel.set(r.channel, row);
  }
  const channels = [...byChannel].sort((a, b) => b[1].cost - a[1].cost).slice(0, 6);
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '—');

  return (
    <div className="space-y-6">
      {data.unpricedModels.length > 0 && (
        <p className="rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn">
          Sem preço cadastrado em data/pricing.json: {data.unpricedModels.join(', ')}. O custo dessas chamadas fica de fora.
        </p>
      )}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <Stat label="Perguntas hoje" value={int(questions.length)} sub={`${int(people)} ${people === 1 ? 'pessoa' : 'pessoas'}`} />
        <Stat
          label="Custo hoje"
          value={usd(sumCost(todayRuns))}
          sub={`entrada ${usd(sumCost(todayRuns, 'costIn'))} · saída ${usd(sumCost(todayRuns, 'costOut'))}`}
        />
        <Stat label="Custo em 7 dias" value={usd(weekCost)} sub={`entrada ${usd(sumCost(data.runs, 'costIn'))} · saída ${usd(sumCost(data.runs, 'costOut'))}`} />
        <Stat label="Orçamento do dia" value={`${int(data.budget.used)} / ${int(data.budget.limit)}`} sub="perguntas com IA (profundo conta 5)" />
        <Stat label="Modo profundo hoje" value={int(deep.length)} sub={usd(sumCost(deep))} />
        <Stat label="Erros hoje" value={pct(errors.length, questions.length)} sub={`${int(errors.length)} de ${int(questions.length)}`} />
        <Stat label="Do cache" value={pct(cached.length, questions.length)} sub="sem gastar GPU nem IA" />
        <Stat
          label="Custo médio"
          value={usd(questions.length ? (sumCost(questions) ?? 0) / Math.max(1, questions.length - cached.length) : null)}
          sub="por pergunta respondida pela IA"
        />
        <Stat
          label="Tempo médio"
          value={questions.length ? `${(questions.reduce((s, r) => s + r.latencyMs, 0) / questions.length / 1000).toFixed(1)} s` : '—'}
          sub="até a resposta terminar"
        />
      </div>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <DailyCost runs={data.runs} />
        <section className="rounded-xl bg-surface p-4 ring-1 ring-line">
          <h3 className="text-xs text-fg-2">Canais que mais custaram</h3>
          <p className="text-xs text-fg-4">últimos 7 dias</p>
          <ul className="mt-3 space-y-2 text-xs">
            {channels.length === 0 && <li className="text-fg-4">Nada ainda.</li>}
            {channels.map(([channel, row]) => (
              <li key={channel} className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-fg-2">{channel}</span>
                <span className="text-fg-4 tabular-nums">{int(row.count)}</span>
                <span className="w-20 text-right font-mono text-fg tabular-nums">{usd(row.cost)}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
};

const RUN_DAYS = [1, 7, 30] as const;

const Runs: React.FC = () => {
  const [days, setDays] = useState<number>(1);
  const [mode, setMode] = useState<'todos' | 'normal' | 'profundo' | 'erros'>('todos');
  const [open, setOpen] = useState<string | null>(null);
  const data = useRuns(days);

  const runs = (data?.runs ?? []).filter((r) => {
    if (r.kind !== 'question') return mode === 'todos';
    if (mode === 'erros') return Boolean(r.error);
    return mode === 'todos' || r.mode === mode;
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Segmented
          value={days}
          onChange={setDays}
          options={RUN_DAYS.map((d) => ({ value: d, label: d === 1 ? 'Hoje' : `${d} dias` }))}
        />
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            { value: 'todos', label: 'Todas' },
            { value: 'normal', label: 'Normal' },
            { value: 'profundo', label: 'Profundo' },
            { value: 'erros', label: 'Com erro' }
          ]}
        />
        <span className="ml-auto text-xs text-fg-4 tabular-nums">
          {int(runs.length)} · {usd(sumCost(runs))}
        </span>
      </div>

      {!data ? (
        <Loading />
      ) : runs.length === 0 ? (
        <p className="rounded-xl py-10 text-center text-xs text-fg-4 ring-1 ring-line">Nenhuma execução nesse período.</p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-xl ring-1 ring-line">
          {runs.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => setOpen(open === r.id ? null : r.id)}
                className="flex w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left text-xs transition-colors hover:bg-white/[0.03]"
              >
                <span className="w-11 shrink-0 font-mono text-fg-4 tabular-nums">
                  {new Date(r.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}
                </span>
                <span
                  className={cx(
                    'w-16 shrink-0 rounded px-1.5 text-center text-[10px] leading-4',
                    r.kind === 'background' ? 'bg-white/[0.06] text-fg-4' : r.mode === 'profundo' ? 'bg-accent/15 text-accent' : 'bg-white/[0.06] text-fg-3'
                  )}
                >
                  {r.kind === 'background' ? 'fundo' : r.mode}
                </span>
                <span className="min-w-0 flex-1 truncate text-fg-2">
                  {r.question ?? 'Tarefa de fundo'}
                  {r.channel && <span className="text-fg-4"> · {r.channel}</span>}
                </span>
                {r.error ? (
                  <span className="shrink-0 text-accent" title={r.error}>
                    {r.error === 'cancelado pelo usuário' ? 'cancelado' : 'erro'}
                  </span>
                ) : r.cached ? (
                  <span className="shrink-0 text-fg-4">cache</span>
                ) : null}
                <span className="hidden w-14 shrink-0 text-right text-fg-4 tabular-nums sm:inline">{(r.latencyMs / 1000).toFixed(1)} s</span>
                <span className="w-20 shrink-0 text-right font-mono text-fg tabular-nums">{usd(r.cost)}</span>
              </button>
              {open === r.id && <RunDetail run={r} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const RunDetail: React.FC<{ run: Run }> = ({ run }) => (
  <div className="space-y-3 bg-white/[0.02] px-3.5 pt-1 pb-4 text-xs">
    {run.question && (
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-sm text-fg">{run.question}</p>
        {answerUrl(run) ? (
          <a
            href={answerUrl(run)!}
            target="_blank"
            rel="noopener"
            className="inline-flex items-center gap-1 text-accent transition-opacity hover:opacity-80"
          >
            Ver resposta <ExternalLink size={11} />
          </a>
        ) : (
          <span className="text-fg-4">resposta não salva (feita fora da tela ou cancelada)</span>
        )}
      </div>
    )}
    <dl className="flex flex-wrap gap-x-5 gap-y-1 text-fg-3 tabular-nums">
      <div>
        <dt className="inline text-fg-4">Quando </dt>
        <dd className="inline">{new Date(run.at).toLocaleString('pt-BR')}</dd>
      </div>
      <div>
        <dt className="inline text-fg-4">Tempo </dt>
        <dd className="inline">{(run.latencyMs / 1000).toFixed(1)} s</dd>
      </div>
      <div>
        <dt className="inline text-fg-4">Tokens </dt>
        <dd className="inline">{int(tokens(run))}</dd>
      </div>
      {run.calls.length > 0 && (
        <div>
          <dt className="inline text-fg-4">Entrada do cache </dt>
          <dd className="inline">{cachedShare(run.calls)}</dd>
        </div>
      )}
      {run.tools !== undefined && (
        <div>
          <dt className="inline text-fg-4">Ferramentas </dt>
          <dd className="inline">{run.tools}</dd>
        </div>
      )}
      {run.who && (
        <div>
          <dt className="inline text-fg-4">Pessoa </dt>
          <dd className="inline font-mono">{run.admin ? 'admin' : run.who}</dd>
        </div>
      )}
    </dl>
    {run.error && <p className="text-accent">{run.error}</p>}
    {run.calls.length > 0 && (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[40rem] text-left tabular-nums">
          <thead className="text-fg-4">
            <tr>
              <th className="py-1 font-normal">Chamada</th>
              <th className="py-1 text-right font-normal">Entrada</th>
              <th className="py-1 text-right font-normal">Cache</th>
              <th className="py-1 text-right font-normal">Saída</th>
              <th className="py-1 text-right font-normal">Pensamento</th>
              <th className="py-1 text-right font-normal">Custo entrada</th>
              <th className="py-1 text-right font-normal">Custo saída</th>
            </tr>
          </thead>
          <tbody className="text-fg-2">
            {run.calls.map((c, i) => (
              <tr key={i} className="border-t border-line">
                <td className="py-1 text-fg-3">
                  {i + 1}. {c.model}
                </td>
                <td className="py-1 text-right">{int(c.input)}</td>
                <td className="py-1 text-right">{int(c.cached)}</td>
                <td className="py-1 text-right">{int(c.output)}</td>
                <td className="py-1 text-right">{int(c.thinking)}</td>
                <td className="py-1 text-right font-mono">{usd(c.costIn)}</td>
                <td className="py-1 text-right font-mono">{usd(c.costOut)}</td>
              </tr>
            ))}
            <tr className="border-t border-line-strong text-fg">
              <td className="py-1 text-fg-3">Total</td>
              <td className="py-1 text-right">{int(run.calls.reduce((s, c) => s + c.input, 0))}</td>
              <td className="py-1 text-right">{int(run.calls.reduce((s, c) => s + c.cached, 0))}</td>
              <td className="py-1 text-right">{int(run.calls.reduce((s, c) => s + c.output, 0))}</td>
              <td className="py-1 text-right">{int(run.calls.reduce((s, c) => s + c.thinking, 0))}</td>
              <td className="py-1 text-right font-mono">{usd(run.costIn)}</td>
              <td className="py-1 text-right font-mono">{usd(run.costOut)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    )}
  </div>
);

const Queue: React.FC = () => {
  const [queue, setQueue] = useState<QueueSnapshot | null>(null);
  useEffect(() => {
    const load = () =>
      fetch('/api/ingest/queue')
        .then((res) => (res.ok ? res.json() : null))
        .then((q) => q && setQueue(q))
        .catch(() => {});
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, []);
  return queue ? <IngestQueuePanel queue={queue} onChanged={setQueue} /> : <Loading />;
};

const System: React.FC<{ channelHandle: string }> = ({ channelHandle }) => {
  const [t, setT] = useState<SystemTelemetry | null>(null);
  useEffect(() => {
    const load = () =>
      fetch(`/api/system/telemetry?channel=${encodeURIComponent(channelHandle)}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((d) => d && setT(d))
        .catch(() => {});
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [channelHandle]);
  if (!t) return <Loading />;
  const gb = (mb: number) => (mb / 1024).toFixed(1);
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <Stat
        label={t.gpu.name || 'GPU'}
        value={t.gpu.available ? `${gb(t.gpu.vramUsedMb)} / ${gb(t.gpu.vramTotalMb)} GB` : '—'}
        sub={t.gpu.available ? `${t.gpu.gpuUtilPercent}% · ${t.gpu.tempC}°C · ${Math.round(t.gpu.powerDrawW)} W` : 'VRAM'}
      />
      <Stat label="CPU" value={`load ${t.system.loadAvg.toFixed(1)}`} sub={`${t.system.cpuCores} núcleos · ${t.system.cpuModel}`} />
      <Stat label="RAM" value={`${gb(t.system.ramUsedMb)} / ${gb(t.system.ramTotalMb)} GB`} sub={`Node ${t.system.nodeRssMb} MB`} />
      <Stat label="Embedder" value={t.embedder.model.split('/').pop() || '—'} sub={`${t.embedder.status} · ${t.embedder.device}`} />
    </div>
  );
};

const Loading: React.FC = () => (
  <div className="flex justify-center py-16">
    <Spinner className="size-4" />
  </div>
);

interface AdminViewProps {
  channelHandle: string;
  onSelectChannel: (handle: string) => void;
  onAddChannel: () => void;
  onInspectVideo: (videoId: string, videoTitle: string) => void;
  onIngestState: (state: IngestState) => void;
}

export const AdminView: React.FC<AdminViewProps> = ({ channelHandle, onSelectChannel, onAddChannel, onInspectVideo, onIngestState }) => {
  const [section, setSection] = useUrlState<Section>('secao', 'geral', { allowed: SECTIONS });
  const current = NAV.find((n) => n.id === section) ?? NAV[0];

  return (
    <div className="mx-auto flex w-full max-w-screen-2xl flex-1 flex-col sm:flex-row">
      <nav className="sticky top-14 z-30 flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-canvas/95 px-3 py-2 backdrop-blur-md [scrollbar-width:none] sm:h-[calc(100dvh-3.5rem)] sm:w-56 sm:flex-col sm:overflow-visible sm:border-r sm:border-b-0 sm:px-3 sm:py-6">
        <p className="mb-2 hidden px-2.5 text-[11px] font-medium tracking-wide text-fg-4 uppercase sm:block">Admin</p>
        {NAV.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setSection(id)}
            className={cx(
              'flex h-9 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm whitespace-nowrap transition-colors',
              section === id ? 'bg-white/[0.07] text-fg' : 'text-fg-3 hover:bg-white/[0.03] hover:text-fg'
            )}
          >
            <Icon size={15} strokeWidth={1.75} className="shrink-0" />
            {label}
          </button>
        ))}
      </nav>

      <div className="min-w-0 flex-1 px-4 py-6 sm:px-8 sm:py-8">
        <div className="mb-6 flex flex-wrap items-center gap-3">
          <h2 className="text-lg font-medium tracking-tight">{current.label}</h2>
          {section === 'canais' && (
            <div className="rounded-lg ring-1 ring-line">
              <ChannelSwitcher channelHandle={channelHandle} onSelect={onSelectChannel} onAddNew={onAddChannel} />
            </div>
          )}
        </div>
        {section === 'geral' && <Overview />}
        {section === 'execucoes' && <Runs />}
        {section === 'canais' &&
          (channelHandle ? (
            <IngestStudioView
              channelHandle={channelHandle}
              onInspectVideo={onInspectVideo}
              onStateUpdate={onIngestState}
              onOpenQueue={() => setSection('fila')}
            />
          ) : (
            <p className="text-sm text-fg-3">Escolha um canal acima.</p>
          ))}
        {section === 'fila' && <Queue />}
        {section === 'sistema' && <System channelHandle={channelHandle} />}
      </div>
    </div>
  );
};
