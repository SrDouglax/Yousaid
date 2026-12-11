import React from 'react';
import { AnimatePresence, motion } from 'motion/react';

export const cx = (...parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ');

export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

// Fonte única da marca: mesmo desenho de public/logo.svg e public/favicon.svg
export const LOGO_PATHS = [
  'M3.3 9.5L4.6 10.8V13.2L3.3 14.5L2 13.2V10.8Z',
  'M7.7 6.4L9 7.7V16.3L7.7 17.6L6.4 16.3V7.7Z',
  'M12.1 2.5L13.4 3.8V20.2L12.1 21.5L10.8 20.2V3.8Z',
  'M16.5 6.4L17.8 7.7V16.3L16.5 17.6L15.2 16.3V7.7Z'
];
export const LOGO_PLAY_PATH = 'M19.6 8.2V15.8L23.5 12Z';

/** Onda de voz que termina num play: a fala leva direto ao momento do vídeo */
export const Logo: React.FC<{ size?: number; className?: string }> = ({ size = 22, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className}>
    {LOGO_PATHS.map((d) => (
      <path key={d} d={d} className="fill-fg" />
    ))}
    <path d={LOGO_PLAY_PATH} className="fill-accent" />
  </svg>
);

type ButtonVariant = 'primary' | 'secondary' | 'ghost';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: 'sm' | 'md';
}

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-fg text-canvas hover:bg-white disabled:bg-fg/40',
  secondary: 'bg-raised text-fg ring-1 ring-inset ring-line-strong hover:bg-white/[0.08]',
  ghost: 'text-fg-2 hover:bg-white/[0.06] hover:text-fg'
};

export const Button: React.FC<ButtonProps> = ({
  variant = 'secondary',
  size = 'md',
  className,
  ...props
}) => (
  <button
    type="button"
    {...props}
    className={cx(
      'inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-60',
      'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fg/40',
      size === 'sm' ? 'h-7 px-2.5 text-xs' : 'h-9 px-3.5 text-sm',
      VARIANTS[variant],
      className
    )}
  />
);

export const IconButton: React.FC<React.ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }> = ({
  className,
  active,
  ...props
}) => (
  <button
    type="button"
    {...props}
    className={cx(
      'inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors',
      active ? 'bg-white/[0.08] text-fg' : 'text-fg-3 hover:bg-white/[0.06] hover:text-fg',
      className
    )}
  />
);

export const Spinner: React.FC<{ className?: string }> = ({ className }) => (
  <span
    className={cx('inline-block size-3.5 animate-spin rounded-full border-[1.5px] border-current border-r-transparent', className)}
  />
);

interface SegmentedProps<T extends string | number> {
  value: T;
  /** Com `icon`, a opção mostra só o ícone; o nome aparece no hover (e fica para leitores de tela) */
  options: Array<{ value: T; label: string; hint?: string; icon?: React.ReactNode }>;
  onChange: (value: T) => void;
  className?: string;
}

export function Segmented<T extends string | number>({ value, options, onChange, className }: SegmentedProps<T>) {
  return (
    <div className={cx('inline-flex rounded-lg bg-white/[0.04] p-0.5 ring-1 ring-inset ring-line', className)}>
      {options.map((opt) => (
        <button
          key={String(opt.value)}
          type="button"
          title={opt.icon ? (opt.hint ? `${opt.label} · ${opt.hint}` : opt.label) : opt.hint}
          aria-label={opt.icon ? opt.label : undefined}
          onClick={() => onChange(opt.value)}
          className={cx(
            'flex h-7 flex-1 cursor-pointer items-center justify-center rounded-md text-xs font-medium whitespace-nowrap transition-colors',
            opt.icon ? 'w-8 px-0' : 'px-2.5',
            opt.value === value ? 'bg-raised text-fg shadow-sm ring-1 ring-line-strong' : 'text-fg-3 hover:text-fg'
          )}
        >
          {opt.icon ?? opt.label}
        </button>
      ))}
    </div>
  );
}

export const Dot: React.FC<{ tone?: 'ok' | 'accent' | 'warn' | 'idle'; pulse?: boolean }> = ({
  tone = 'ok',
  pulse
}) => {
  const color = { ok: 'bg-ok', accent: 'bg-accent', warn: 'bg-warn', idle: 'bg-fg-4' }[tone];
  return (
    <span className="relative inline-flex size-1.5 shrink-0">
      {pulse && <span className={cx('absolute inset-0 animate-ping rounded-full opacity-60', color)} />}
      <span className={cx('relative size-1.5 rounded-full', color)} />
    </span>
  );
};

export const Modal: React.FC<{
  onClose: () => void;
  children: React.ReactNode;
  className?: string;
}> = ({ onClose, children, className }) => {
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 px-4 pt-[12vh] backdrop-blur-sm animate-fade-in"
      onMouseDown={onClose}
    >
      <div
        onMouseDown={(e) => e.stopPropagation()}
        className={cx('w-full rounded-xl bg-surface shadow-2xl ring-1 ring-line-strong', className)}
      >
        {children}
      </div>
    </div>
  );
};

const MORPH_TRANSITION = { duration: 0.28, ease: [0.32, 0.72, 0, 1] as const };

/**
 * Troca de conteúdo no mesmo lugar: o valor antigo se dissolve (fade + blur) enquanto o novo se forma por cima.
 * `id` identifica o conteúdo; quando muda, acontece a transição. O pai precisa de `position: relative`.
 */
export const Morph: React.FC<{
  id: string | number;
  children: React.ReactNode;
  className?: string;
  as?: 'span' | 'div' | 'p' | 'h4';
}> = ({ id, children, className, as = 'div' }) => {
  const Tag = motion[as];
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <Tag
        key={id}
        className={className}
        initial={{ opacity: 0, filter: 'blur(6px)' }}
        animate={{ opacity: 1, filter: 'blur(0px)' }}
        exit={{ opacity: 0, filter: 'blur(6px)' }}
        transition={MORPH_TRANSITION}
      >
        {children}
      </Tag>
    </AnimatePresence>
  );
};

/** Imagem que se dissolve na próxima só depois que a nova terminou de carregar (sem piscar vazio) */
export const MorphImage: React.FC<{ src: string; className?: string }> = ({ src, className }) => {
  const [shown, setShown] = React.useState(src);
  const [incoming, setIncoming] = React.useState<string | null>(null);
  const [ready, setReady] = React.useState(false);

  React.useEffect(() => {
    setReady(false);
    setIncoming(src !== shown ? src : null);
  }, [src]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className={cx('relative', className)}>
      <img src={shown} alt="" referrerPolicy="no-referrer" className="absolute inset-0 size-full object-cover" />
      {incoming && (
        <motion.img
          key={incoming}
          src={incoming}
          alt=""
          referrerPolicy="no-referrer"
          className="absolute inset-0 size-full object-cover"
          initial={{ opacity: 0, filter: 'blur(8px)' }}
          // Só dissolve quando os pixels existem; ao terminar, vira a imagem de base
          animate={ready ? { opacity: 1, filter: 'blur(0px)' } : { opacity: 0 }}
          transition={MORPH_TRANSITION}
          onLoad={() => setReady(true)}
          onAnimationComplete={() => {
            if (!ready) return;
            setShown(incoming);
            setIncoming(null);
            setReady(false);
          }}
        />
      )}
    </div>
  );
};

/** Acompanha a altura do conteúdo com animação (sem escalar o texto, como faria o `layout` do motion) */
export const AutoHeight: React.FC<{ children: React.ReactNode; className?: string }> = ({ children, className }) => {
  const innerRef = React.useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = React.useState<number | 'auto'>('auto');

  React.useLayoutEffect(() => {
    const el = innerRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <motion.div
      className="overflow-hidden"
      initial={false}
      animate={{ height }}
      transition={MORPH_TRANSITION}
    >
      <div ref={innerRef} className={className}>
        {children}
      </div>
    </motion.div>
  );
};

const HIGHLIGHT_STOP_WORDS = new Set([
  'que', 'com', 'para', 'por', 'uma', 'uns', 'umas', 'dos', 'das', 'nos', 'nas', 'ele', 'ela', 'eles', 'elas',
  'isso', 'esse', 'essa', 'como', 'qual', 'quais', 'onde', 'quando', 'sobre', 'mais', 'foi', 'ser', 'tem', 'the', 'and'
]);
const fold = (text: string) => text.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

/** Raízes das palavras para casar sem ligar para acento, maiúsculas e flexão ("chocolates" casa "chocolate") */
export const termStems = (terms: Array<string | null | undefined>): string[] =>
  [...new Set(terms.flatMap((t) => fold(t ?? '').split(/[^\p{L}\p{N}]+/u)))]
    .filter((w) => w.length >= 3 && !HIGHLIGHT_STOP_WORDS.has(w))
    .map((w) => (w.length > 5 ? w.slice(0, w.length - Math.min(2, w.length - 5)) : w));

export const matchesStem = (word: string, stems: string[]) => {
  const folded = fold(word);
  return stems.some((stem) => folded.startsWith(stem));
};

/**
 * Marca no texto as palavras buscadas (`stems`) e, com mais força, as que respondem à pergunta (`strong`).
 * Casa pela raiz e sem ligar para acento e maiúsculas.
 */
export const TermHighlight: React.FC<{ text: string; stems: string[]; strong?: string[] }> = ({
  text,
  stems,
  strong = []
}) => {
  if (stems.length === 0 && strong.length === 0) return <>{text}</>;
  // Divide mantendo os separadores, para remontar o texto exatamente como era
  return (
    <>
      {text.split(/([\p{L}\p{N}]+)/u).map((part, i) => {
        if (i % 2 === 1 && matchesStem(part, strong)) {
          return (
            <mark key={i} className="rounded-sm bg-warn/20 px-0.5 font-medium text-fg">
              {part}
            </mark>
          );
        }
        if (i % 2 === 1 && matchesStem(part, stems)) {
          return (
            <mark key={i} className="rounded-sm bg-accent/20 px-0.5 text-fg">
              {part}
            </mark>
          );
        }
        return <React.Fragment key={i}>{part}</React.Fragment>;
      })}
    </>
  );
};

/** Marca no texto as palavras da busca (atalho para uma consulta em texto livre) */
export const Highlight: React.FC<{ text: string; query?: string | null }> = ({ text, query }) => {
  const stems = React.useMemo(() => termStems([query]), [query]);
  return <TermHighlight text={text} stems={stems} />;
};

/** Controle deslizante no estilo da interface (trilho fino, pino pequeno) */
export const Slider: React.FC<
  Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> & { onValue: (value: number) => void }
> = ({ onValue, className, ...props }) => (
  <input type="range" {...props} onChange={(e) => onValue(Number(e.target.value))} className={cx('slider', className)} />
);

/** Botão que abre um painel pequeno de ajustes; fecha com clique fora ou Esc */
export const Popover: React.FC<{
  trigger: (props: { open: boolean; toggle: () => void }) => React.ReactNode;
  children: React.ReactNode;
  className?: string;
}> = ({ trigger, children, className }) => {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen(!open) })}
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.12 }}
            className={cx(
              'absolute top-full right-0 z-30 mt-2 w-64 rounded-xl bg-surface p-3 shadow-2xl ring-1 ring-line-strong',
              className
            )}
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
