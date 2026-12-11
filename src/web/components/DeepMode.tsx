import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { AudioLines, ChartColumn, ChevronDown, Clapperboard, FileText, ListOrdered, Search, type LucideIcon } from 'lucide-react';
import type { ActivityItem } from './AnswerActivity.js';
import { cx } from './ui.js';

/**
 * Modo profundo (o "modo agente" do servidor): a IA investiga a base sozinha, com mais ferramentas.
 * Aqui ficam o glifo, o botão de ligar, a moldura animada da busca e a linha do tempo da investigação.
 */

const SEEN_KEY = 'yousaid:deepSeen';

/** Núcleo com dois satélites em órbitas inclinadas; as órbitas giram quando o modo está ativo */
export const DeepGlyph: React.FC<{ size?: number; active?: boolean; fast?: boolean; className?: string }> = ({
  size = 16,
  active = false,
  fast = false,
  className
}) => {
  const orbit = (rx: number, ry: number) => `M ${-rx} 0 a ${rx} ${ry} 0 1 0 ${rx * 2} 0 a ${rx} ${ry} 0 1 0 ${-rx * 2} 0`;
  const orbits = [
    { rx: 9.5, ry: 3.6, angle: -28, dur: fast ? 1.1 : 2.6, still: -9.5 },
    { rx: 8, ry: 3, angle: 38, dur: fast ? 1.5 : 3.6, still: 8 }
  ];
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className={className} aria-hidden>
      {orbits.map((o, i) => (
        <g key={i} transform={`translate(12 12) rotate(${o.angle})`}>
          <path d={orbit(o.rx, o.ry)} stroke="currentColor" strokeOpacity={active ? 0.45 : 0.3} strokeWidth={1.2} />
          <circle r={1.9} cx={active ? 0 : o.still} fill="currentColor">
            {active && (
              <animateMotion dur={`${o.dur}s`} repeatCount="indefinite" path={orbit(o.rx, o.ry)} keyPoints={i ? '1;0' : '0;1'} keyTimes="0;1" calcMode="linear" />
            )}
          </circle>
        </g>
      ))}
      <circle cx={12} cy={12} r={2.6} fill="currentColor" />
    </svg>
  );
};

/**
 * Botão do modo profundo: só o glifo; o nome aparece ao passar o mouse e, por um instante, ao ligar/desligar.
 * Um ponto pulsando marca a novidade até a primeira vez que é ligado.
 */
export const DeepToggle: React.FC<{ on: boolean; onChange: (on: boolean) => void }> = ({ on, onChange }) => {
  const [hover, setHover] = useState(false);
  const [flash, setFlash] = useState(false);
  const [burst, setBurst] = useState(0);
  const [seen, setSeen] = useState(() => {
    try {
      return localStorage.getItem(SEEN_KEY) === '1';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(false), 1400);
    return () => clearTimeout(t);
  }, [flash]);

  const toggle = () => {
    const next = !on;
    onChange(next);
    setFlash(true);
    if (next) setBurst((b) => b + 1);
    if (!seen) {
      setSeen(true);
      try {
        localStorage.setItem(SEEN_KEY, '1');
      } catch {
        // ignora
      }
    }
  };

  const showLabel = hover || flash;
  const labelText = flash ? (on ? 'Profundo ligado' : 'Profundo desligado') : 'Profundo';
  const labelRef = useRef<HTMLSpanElement>(null);
  const [labelWidth, setLabelWidth] = useState(0);
  useLayoutEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    const measure = () => setLabelWidth(el.offsetWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return (
    <motion.button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label="Modo profundo"
      onHoverStart={() => setHover(true)}
      onHoverEnd={() => setHover(false)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={toggle}
      whileTap={{ scale: 0.92 }}
      title={on ? 'Modo profundo ligado: investiga a base com mais ferramentas, leva mais tempo' : 'Modo profundo: investiga a base com mais ferramentas (em teste)'}
      className={cx(
        'relative inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 overflow-visible rounded-full px-2 text-xs transition-colors',
        on ? 'bg-accent/12 text-accent' : 'text-fg-3 hover:bg-white/[0.05] hover:text-fg'
      )}
    >
      <span className="relative flex size-5 items-center justify-center">
        <DeepGlyph size={20} active={on} />
        {/* Anel que se expande ao ligar */}
        <AnimatePresence>
          {burst > 0 && (
            <motion.span
              key={burst}
              initial={{ scale: 0.6, opacity: 0.7 }}
              animate={{ scale: 2.6, opacity: 0 }}
              transition={{ duration: 0.7, ease: 'easeOut' }}
              className="pointer-events-none absolute inset-0 rounded-full ring-2 ring-accent"
            />
          )}
        </AnimatePresence>
        {!seen && (
          <span className="absolute -top-0.5 -right-0.5 flex size-1.5">
            <span className="absolute inset-0 animate-ping rounded-full bg-accent opacity-75" />
            <span className="relative size-1.5 rounded-full bg-accent" />
          </span>
        )}
      </span>
      {/* O nome abre e fecha pela largura, dentro do próprio botão; a largura segue o texto medido, então
          trocar de "Profundo" para "Profundo ligado" também anima em vez de pular */}
      <motion.span
        initial={false}
        animate={{ width: showLabel ? labelWidth : 0, opacity: showLabel ? 1 : 0 }}
        transition={{ type: 'spring', stiffness: 380, damping: 36, opacity: { duration: 0.2 } }}
        className="relative -ml-1.5 overflow-hidden"
      >
        {/* relative: o texto que sai na troca fica posicionado aqui dentro e é cortado junto, sem escapar do botão */}
        <span ref={labelRef} className="relative flex w-max items-center gap-1.5 pl-1.5 whitespace-nowrap">
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span
              key={labelText}
              initial={{ opacity: 0, y: 5, filter: 'blur(2px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              exit={{ opacity: 0, y: -5, filter: 'blur(2px)' }}
              transition={{ duration: 0.22, ease: 'easeOut' }}
            >
              {labelText}
            </motion.span>
          </AnimatePresence>
          {!seen && !flash && (
            <span className="rounded-full bg-accent/15 px-1.5 py-px text-[9px] font-semibold tracking-wide text-accent uppercase">novo</span>
          )}
        </span>
      </motion.span>
    </motion.button>
  );
};

const BASE_SPEED = 80;
const BASE_ARC = 160;
const rand = (min: number, max: number) => min + Math.random() * (max - min);

function borderGradient(angle: number, arc: number, power: number): string {
  const red = `rgb(255 77 79 / ${(0.9 * power).toFixed(2)})`;
  const hot = `rgb(255 190 170 / ${power.toFixed(2)})`;
  const at = (f: number) => `${Math.round(360 - arc * f)}deg`;
  return `conic-gradient(from ${angle.toFixed(1)}deg, transparent ${at(1)}, ${red} ${at(0.5)}, ${hot} ${at(0.25)}, ${red} ${at(0.125)}, transparent 360deg)`;
}

/** Moldura da busca com o modo ligado: uma luz percorre a borda, com ritmo e rastro variando de leve */
export const DeepFrame: React.FC<{ on: boolean; visible?: boolean; busy?: boolean; children: React.ReactNode }> = ({ on, visible = true, busy, children }) => {
  const ref = useRef<HTMLDivElement>(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    let angle = rand(0, 360);
    let speed = BASE_SPEED;
    let arc = BASE_ARC;
    let power = 1;
    let target = { speed, arc, power, until: 0 };
    const draw = () => {
      el.style.setProperty('--deep-bg', borderGradient(angle, arc, power));
      el.style.setProperty('--deep-glow', (busyRef.current ? 0.6 : 0.35 * power).toFixed(2));
    };
    draw();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let frame = 0;
    let last = performance.now();
    const tick = (ms: number) => {
      const dt = Math.min(0.05, (ms - last) / 1000);
      last = ms;
      if (ms >= target.until) {
        target = { speed: BASE_SPEED * rand(0.75, 1.3), arc: BASE_ARC * rand(0.8, 1.1), power: rand(0.85, 1), until: ms + rand(2500, 6000) };
      }
      const ease = 1 - Math.exp(-dt * 0.8);
      speed += (target.speed - speed) * ease;
      arc += (target.arc - arc) * ease;
      power += (target.power - power) * ease;
      angle = (angle + speed * (busyRef.current ? 3.2 : 1) * dt) % 360;
      draw();
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [on]);

  return (
    <div ref={ref} className={cx('relative isolate rounded-xl', on && 'deep-frame', on && !visible && 'deep-frame-hidden')}>
      {children}
    </div>
  );
};

const TOOL_ICONS: Record<string, LucideIcon> = {
  buscar_trechos: AudioLines,
  ler_transcricao: FileText,
  detalhes_video: Clapperboard,
  buscar_videos: Search,
  listar_videos: ListOrdered,
  contar_por_periodo: ChartColumn
};

const useElapsed = (startedAt: number | null, running: boolean) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [running]);
  return startedAt ? Math.max(0, (now - startedAt) / 1000) : 0;
};

/** Número que rola para cima quando muda */
const Ticker: React.FC<{ value: number | string }> = ({ value }) => (
  <span className="relative inline-flex overflow-hidden tabular-nums">
    <AnimatePresence initial={false} mode="popLayout">
      <motion.span
        key={value}
        initial={{ y: '100%', opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={{ y: '-100%', opacity: 0 }}
        transition={{ type: 'spring', stiffness: 600, damping: 38 }}
      >
        {value}
      </motion.span>
    </AnimatePresence>
  </span>
);

const Stat: React.FC<{ value: number | string; label: string }> = ({ value, label }) => (
  <span className="inline-flex items-baseline gap-1">
    <span className="font-mono text-fg-2">
      <Ticker value={value} />
    </span>
    <span className="text-fg-4">{label}</span>
  </span>
);

const Timeline: React.FC<{ items: ActivityItem[] }> = ({ items }) => (
  <ol className="relative space-y-1" aria-live="polite" aria-label="O que a investigação está fazendo">
    <AnimatePresence initial={false}>
      {items.map((it, i) => {
        const Icon = it.tool ? TOOL_ICONS[it.tool] ?? Search : null;
        const running = it.status === 'running';
        return (
          <motion.li
            key={it.key}
            layout
            initial={{ opacity: 0, y: 10, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            transition={{ type: 'spring', stiffness: 380, damping: 30, delay: Math.min(i, 3) * 0.02 }}
            className="relative flex gap-3 py-1"
          >
            {/* Linha que liga os passos */}
            {i < items.length - 1 && (
              <motion.span
                initial={{ scaleY: 0 }}
                animate={{ scaleY: 1 }}
                transition={{ duration: 0.35, ease: 'easeOut' }}
                className="absolute top-7 bottom-[-6px] left-[11px] w-px origin-top bg-gradient-to-b from-line-strong to-line"
              />
            )}
            <span
              className={cx(
                'relative z-10 mt-0.5 flex size-[23px] shrink-0 items-center justify-center rounded-full ring-1 transition-colors duration-500',
                it.thought
                  ? 'bg-transparent text-fg-4 ring-transparent'
                  : running
                    ? 'bg-accent/10 text-accent ring-accent/40'
                    : 'bg-surface text-fg-3 ring-line-strong'
              )}
            >
              {running && !it.thought && (
                <motion.span
                  className="absolute inset-0 rounded-full ring-1 ring-accent/60"
                  animate={{ scale: [1, 1.5], opacity: [0.6, 0] }}
                  transition={{ duration: 1.2, repeat: Infinity, ease: 'easeOut' }}
                />
              )}
              {it.thought ? <span className="text-sm leading-none">“</span> : Icon ? <Icon size={12} /> : <DeepGlyph size={13} active={running} />}
            </span>
            <div className="min-w-0 flex-1 pt-[3px]">
              <p
                className={cx(
                  'text-sm leading-snug',
                  it.thought ? 'text-fg-3 italic' : running ? 'shimmer-text' : 'text-fg-2'
                )}
              >
                {it.text}
              </p>
              <AnimatePresence initial={false}>
                {it.detail && (
                  <motion.p
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    className="mt-0.5 overflow-hidden text-xs text-fg-4"
                  >
                    {it.detail}
                  </motion.p>
                )}
              </AnimatePresence>
            </div>
          </motion.li>
        );
      })}
    </AnimatePresence>
  </ol>
);

/**
 * A investigação do modo profundo. Enquanto não há resposta: aberta, com o núcleo girando e os números ao vivo.
 * Depois: uma linha-resumo que abre a linha do tempo completa.
 */
export const DeepInvestigation: React.FC<{
  items: ActivityItem[];
  running: boolean;
  /** Já há texto da resposta: os passos recolhem para cima e fica o resumo */
  answered: boolean;
  startedAt: number | null;
  /** Tempo final (resposta salva) */
  totalSec?: string;
  onCollapsed?: () => void;
}> = ({ items, running, answered, startedAt, totalSec, onCollapsed }) => {
  const [open, setOpen] = useState(false);
  const elapsed = useElapsed(startedAt, running);
  const tools = items.filter((it) => it.tool);
  const videos = new Set(tools.map((it) => it.videoId).filter(Boolean)).size;
  const steps = items.filter((it) => it.key !== 'agent');
  const seconds = running ? elapsed.toFixed(0) : totalSec ? Number(totalSec).toFixed(0) : elapsed.toFixed(0);
  const expanded = !answered || open;

  const stats = (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs">
      <Stat value={tools.length} label={tools.length === 1 ? 'consulta' : 'consultas'} />
      {videos > 0 && <Stat value={videos} label={videos === 1 ? 'vídeo aberto' : 'vídeos abertos'} />}
      <Stat value={`${seconds}s`} label="" />
    </span>
  );

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className={answered ? 'mb-6' : undefined}>
      <AnimatePresence initial={false} mode="popLayout">
        {answered ? (
          <motion.button
            key="summary"
            type="button"
            onClick={() => setOpen(!open)}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="group -ml-2 inline-flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-white/[0.04]"
          >
            <DeepGlyph size={16} active={running} className="text-accent" />
            <span className="text-xs text-fg-2">Investigação</span>
            {stats}
            <ChevronDown size={13} className={cx('text-fg-4 transition-transform duration-300', open && 'rotate-180')} />
          </motion.button>
        ) : (
          <motion.div key="live" exit={{ opacity: 0, scale: 0.96, filter: 'blur(4px)' }} className="mb-5 flex items-center gap-4">
            <div className="relative flex size-12 shrink-0 items-center justify-center">
              <motion.span
                className="absolute inset-0 rounded-full bg-accent/20 blur-xl"
                animate={{ scale: [0.85, 1.15, 0.85], opacity: [0.5, 0.9, 0.5] }}
                transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut' }}
              />
              <DeepGlyph size={40} active fast={running} className="relative text-accent" />
            </div>
            <div className="min-w-0">
              <p className="shimmer-text text-[15px] font-medium">{running ? 'Investigando a base' : 'Investigação'}</p>
              <div className="mt-1">{stats}</div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      <motion.div
        initial={false}
        animate={expanded ? { height: 'auto', opacity: 1 } : { height: 0, opacity: 0 }}
        transition={{ type: 'spring', stiffness: 220, damping: 32 }}
        onAnimationComplete={() => answered && !open && onCollapsed?.()}
        className="-mx-3 overflow-hidden px-3"
      >
        <div className={answered ? 'pt-3 pb-1' : undefined}>
          <Timeline items={steps} />
        </div>
      </motion.div>
    </motion.div>
  );
};
